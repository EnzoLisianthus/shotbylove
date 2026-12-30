// Lightweight MQTT 3.1.1-over-WebSocket signaling.
// The file payload never uses these public testing brokers.
const BROKERS=[
  "wss://broker.emqx.io:8084/mqtt",
  "wss://test.mosquitto.org:8081/mqtt",
  "wss://mqtt.eclipseprojects.io:443/mqtt"
];
const PROTOCOL_VERSION=3;
const encoder=new TextEncoder();
const decoder=new TextDecoder();
const KEY_PATTERN=/^[A-Za-z0-9_-]{22}$/;

function bytesToBase64Url(bytes){
  let bin="";
  for(const b of bytes)bin+=String.fromCharCode(b);
  return btoa(bin).replace(/\+/g,"-").replace(/\//g,"_").replace(/=+$/g,"");
}
function base64UrlToBytes(value){
  const padded=value.replace(/-/g,"+").replace(/_/g,"/")+"===".slice((value.length+3)%4);
  return Uint8Array.from(atob(padded),c=>c.charCodeAt(0));
}
function hex(bytes){return[...new Uint8Array(bytes)].map(b=>b.toString(16).padStart(2,"0")).join("")}
async function sha256(value){return crypto.subtle.digest("SHA-256",encoder.encode(value))}
async function hmac(secret,value){
  const key=await crypto.subtle.importKey("raw",base64UrlToBytes(secret),{name:"HMAC",hash:"SHA-256"},false,["sign"]);
  return bytesToBase64Url(new Uint8Array(await crypto.subtle.sign("HMAC",key,encoder.encode(value))));
}
function canonical(message){return JSON.stringify([message.v,message.room,message.from,message.seq,message.ts,message.type,message.payload])}
function makeClientId(){return bytesToBase64Url(crypto.getRandomValues(new Uint8Array(12)))}
export function createSessionSecret(){return bytesToBase64Url(crypto.getRandomValues(new Uint8Array(16)))}
export function normalizeSessionInput(input){
  let raw=String(input||"").trim();
  if(!raw)return"";
  try{if(/^https?:\/\//i.test(raw))raw=new URL(raw).hash}catch{return""}
  if(raw.startsWith("#"))raw=raw.slice(1);
  if(raw.startsWith("/"))raw=raw.slice(1);
  if(raw.startsWith("join/"))raw=raw.slice(5);
  return KEY_PATTERN.test(raw)?raw:"";
}
export async function sessionLabel(secret){
  const digest=new Uint8Array(await sha256("label:"+secret));
  const alphabet="ABCDEFGHJKLMNPQRSTUVWXYZ23456789";
  let out="";
  for(let i=0;i<8;i++)out+=alphabet[digest[i]%alphabet.length];
  return out.slice(0,4)+"-"+out.slice(4);
}
async function topicForSecret(secret){
  const digest=await sha256("shotbylove:mqtt:v1:"+secret);
  return"sbl-"+hex(digest).slice(0,40);
}

function joinBytes(...pieces){
  const size=pieces.reduce((sum,p)=>sum+p.length,0);
  const out=new Uint8Array(size);
  let pos=0;
  for(const piece of pieces){out.set(piece,pos);pos+=piece.length}
  return out;
}
function mqttString(value){
  const data=encoder.encode(value);
  if(data.length>65535)throw new Error("MQTT string too long");
  return joinBytes(Uint8Array.of(data.length>>8,data.length&255),data);
}
function mqttPacket(header,payload){
  let remaining=payload.length;
  const length=[];
  do{
    let n=remaining%128;
    remaining=Math.floor(remaining/128);
    if(remaining>0)n|=128;
    length.push(n);
  }while(remaining>0);
  return joinBytes(Uint8Array.of(header,...length),payload);
}
function mqttConnect(clientId){
  return mqttPacket(0x10,joinBytes(
    mqttString("MQTT"),
    Uint8Array.of(4,2,0,45), // v3.1.1; clean session; keepalive 45 seconds
    mqttString(clientId)
  ));
}
function mqttSubscribe(topic){
  return mqttPacket(0x82,joinBytes(Uint8Array.of(0,1),mqttString(topic),Uint8Array.of(0)));
}
function mqttPublish(topic,message){
  return mqttPacket(0x30,joinBytes(mqttString(topic),encoder.encode(message)));
}
function readMqttLength(bytes,offset){
  let result=0,multiplier=1;
  for(let i=0;i<4;i++){
    if(offset>=bytes.length)return null;
    const b=bytes[offset++];
    result+=(b&127)*multiplier;
    if((b&128)===0)return{size:result,offset};
    multiplier*=128;
  }
  throw new Error("Invalid MQTT remaining length");
}

class BrokerLink{
  constructor(owner,url){
    this.owner=owner;
    this.url=url;
    this.socket=null;
    this.ready=false;
    this.closed=false;
    this.buffer=new Uint8Array(0);
    this.retryTimer=null;
    this.connectTimer=null;
    this.keepaliveTimer=null;
    this.retryDelay=1500;
    this.lastReply=Date.now();
  }
  start(){
    if(this.closed||this.socket)return;
    let socket;
    try{
      socket=new WebSocket(this.url,"mqtt");
    }catch(error){
      this.retry();
      return;
    }
    this.socket=socket;
    socket.binaryType="arraybuffer";
    this.buffer=new Uint8Array(0);
    this.connectTimer=setTimeout(()=>{
      if(!this.ready&&this.socket===socket)socket.close();
    },10000);
    socket.onopen=()=>{
      if(this.closed||this.socket!==socket)return;
      this.write(mqttConnect("sbl-"+this.owner.clientId));
    };
    socket.onmessage=event=>{
      if(this.closed||this.socket!==socket)return;
      if(!(event.data instanceof ArrayBuffer))return;
      this.lastReply=Date.now();
      try{this.parse(new Uint8Array(event.data))}catch{socket.close()}
    };
    socket.onerror=()=>{if(this.socket===socket&&!this.closed)socket.close()};
    socket.onclose=()=>{
      if(this.socket!==socket)return;
      this.socket=null;
      this.ready=false;
      this.buffer=new Uint8Array(0);
      clearTimeout(this.connectTimer);
      clearInterval(this.keepaliveTimer);
      this.owner.brokerLost();
      this.retry();
    };
  }
  write(data){
    if(this.socket?.readyState!==WebSocket.OPEN)throw new Error("WebSocket closed");
    this.socket.send(data);
  }
  parse(data){
    this.buffer=joinBytes(this.buffer,data);
    if(this.buffer.length>512*1024)throw new Error("Oversized signaling packet");
    let cursor=0;
    while(cursor<this.buffer.length){
      const start=cursor;
      if(start+2>this.buffer.length)break;
      const length=readMqttLength(this.buffer,start+1);
      if(!length)break;
      const end=length.offset+length.size;
      if(end>this.buffer.length)break;
      const header=this.buffer[start];
      this.onPacket(header,this.buffer.subarray(length.offset,end));
      cursor=end;
    }
    if(cursor)this.buffer=this.buffer.slice(cursor);
  }
  onPacket(header,body){
    switch(header>>4){
      case 2: // CONNACK
        if(body.length<2||body[1]!==0)throw new Error("Broker refused MQTT connection");
        this.write(mqttSubscribe(this.owner.topic));
        break;
      case 9: // SUBACK
        if(body.length<3||body[0]!==0||body[1]!==1||body[2]===0x80)throw new Error("Broker refused subscription");
        this.ready=true;
        this.retryDelay=1500;
        clearTimeout(this.connectTimer);
        this.lastReply=Date.now();
        this.keepaliveTimer=setInterval(()=>{
          if(this.socket?.readyState!==WebSocket.OPEN)return;
          if(Date.now()-this.lastReply>75000){this.socket.close();return}
          try{this.write(Uint8Array.of(0xc0,0))}catch{this.socket.close()}
        },20000);
        this.owner.brokerReady(this);
        break;
      case 3: { // PUBLISH QoS 0
        if((header&6)!==0||body.length<2)return;
        const size=(body[0]<<8)|body[1];
        if(2+size>body.length)return;
        const topic=decoder.decode(body.subarray(2,2+size));
        if(topic!==this.owner.topic)return;
        this.owner.receive(decoder.decode(body.subarray(2+size)));
        break;
      }
      case 13: // PINGRESP
        break;
      default:break;
    }
  }
  publish(message){
    if(!this.ready)return false;
    try{this.write(mqttPublish(this.owner.topic,message));return true}
    catch{this.socket?.close();return false}
  }
  retry(){
    if(this.closed||this.retryTimer)return;
    const delay=this.retryDelay;
    this.retryDelay=Math.min(this.retryDelay*2,15000);
    this.retryTimer=setTimeout(()=>{this.retryTimer=null;this.start()},delay);
  }
  resume(){
    if(this.closed)return;
    if(!this.socket)this.start();
  }
  close(){
    this.closed=true;
    this.ready=false;
    clearTimeout(this.retryTimer);
    clearTimeout(this.connectTimer);
    clearInterval(this.keepaliveTimer);
    const socket=this.socket;
    this.socket=null;
    if(socket)try{socket.close()}catch{}
  }
}

export class MqttSignaling extends EventTarget{
  constructor(secret,deviceId){
    super();
    this.secret=secret;
    this.deviceId=deviceId;
    this.clientId=makeClientId();
    this.topic="";
    this.encryptionKey=null;
    this.seq=0;
    this.opened=false;
    this.closed=false;
    this.brokers=[];
    this.messageQueue=Promise.resolve();
    this.seen=new Map();
    this.initialResolve=null;
  }
  async connect(){
    this.topic=await topicForSecret(this.secret);
    this.encryptionKey=await crypto.subtle.importKey("raw",await sha256("shotbylove:signal-encryption:v1:"+this.secret),"AES-GCM",false,["encrypt","decrypt"]);
    if(this.closed)throw new Error("Signaling already closed");
    return new Promise((resolve,reject)=>{
      let finished=false;
      const deadline=setTimeout(()=>{
        if(finished)return;
        finished=true;
        this.initialResolve=null;
        reject(new Error("Secure signaling connection unavailable"));
      },13000);
      this.initialResolve=()=>{
        if(finished)return;
        finished=true;
        clearTimeout(deadline);
        this.initialResolve=null;
        resolve();
      };
      this.brokers=BROKERS.map(url=>new BrokerLink(this,url));
      this.brokers.forEach(broker=>broker.start());
    });
  }
  brokerReady(broker){
    if(this.closed)return;
    this.opened=this.brokers.some(b=>b.ready);
    this.dispatchEvent(new CustomEvent("state",{detail:"connected"}));
    this.initialResolve?.();
  }
  brokerLost(){
    if(this.closed)return;
    const available=this.brokers.some(b=>b.ready);
    if(!available&&this.opened){
      this.opened=false;
      this.dispatchEvent(new CustomEvent("state",{detail:"reconnecting"}));
    }
  }
  receive(raw){
    if(this.closed||raw.length>256*1024)return;
    // Preserve arrival order even though WebCrypto HMAC verification is async.
    this.messageQueue=this.messageQueue.then(async()=>{
      if(this.closed)return;
      const envelope=JSON.parse(raw);
      if(typeof envelope.iv!=="string"||typeof envelope.ct!=="string")return;
      const iv=base64UrlToBytes(envelope.iv);
      if(iv.length!==12)return;
      const plain=await crypto.subtle.decrypt({name:"AES-GCM",iv,additionalData:encoder.encode(this.topic)},this.encryptionKey,base64UrlToBytes(envelope.ct));
      const message=JSON.parse(decoder.decode(plain));
      if(message.from===this.clientId||message.v!==PROTOCOL_VERSION||message.room!==this.topic)return;
      if(!Number.isFinite(message.ts)||Math.abs(Date.now()-message.ts)>120000)return;
      if(typeof message.from!=="string"||!Number.isSafeInteger(message.seq)||message.seq<=0)return;
      const expected=await hmac(this.secret,canonical(message));
      if(expected!==message.sig||this.closed)return;
      let entries=this.seen.get(message.from);
      if(!entries){entries=new Set();this.seen.set(message.from,entries)}
      if(entries.has(message.seq))return;
      entries.add(message.seq);
      if(entries.size>256)entries.delete(entries.values().next().value);
      if(this.seen.size>64)this.seen.delete(this.seen.keys().next().value);
      this.dispatchEvent(new CustomEvent("message",{detail:message}));
    }).catch(()=>{});
  }
  async send(type,payload=null){
    if(!this.opened||this.closed)throw new Error("Signaling is offline");
    const message={v:PROTOCOL_VERSION,room:this.topic,from:this.clientId,seq:++this.seq,ts:Date.now(),type,payload};
    message.sig=await hmac(this.secret,canonical(message));
    if(this.closed)throw new Error("Signaling closed");
    const iv=crypto.getRandomValues(new Uint8Array(12));
    const ct=await crypto.subtle.encrypt({name:"AES-GCM",iv,additionalData:encoder.encode(this.topic)},this.encryptionKey,encoder.encode(JSON.stringify(message)));
    const raw=JSON.stringify({iv:bytesToBase64Url(iv),ct:bytesToBase64Url(new Uint8Array(ct))});
    const delivered=this.brokers.map(b=>b.publish(raw)).some(Boolean);
    if(!delivered)throw new Error("All signaling brokers are disconnected");
  }
  resume(){
    if(this.closed)return;
    this.brokers.forEach(b=>b.resume());
  }
  close(){
    if(this.closed)return;
    this.closed=true;
    this.opened=false;
    this.initialResolve=null;
    this.brokers.forEach(b=>b.close());
    this.brokers=[];
    this.dispatchEvent(new CustomEvent("state",{detail:"closed"}));
  }
}
