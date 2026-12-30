import{createReceiveSink}from"./storage.js?v=0.3.4";
const HIGH_WATER=8*1024*1024;
const READ_BATCH=4*1024*1024;
const BENCHMARK_SIZE=256*1024*1024;
const RECEIVE_WINDOW=32*1024*1024;
const ACK_INTERVAL=2*1024*1024;
const UI_INTERVAL=120;

function id(){return crypto.randomUUID()}
function control(channel,message){
  if(channel.readyState!=="open")throw new Error("Data channel is not open.");
  channel.send(JSON.stringify(message));
}
function humanRate(bytesPerSecond){
  if(!Number.isFinite(bytesPerSecond)||bytesPerSecond<=0)return"—";
  const units=["B/s","KiB/s","MiB/s","GiB/s"];let value=bytesPerSecond,i=0;
  while(value>=1024&&i<units.length-1){value/=1024;i++}
  const display=value>=100?value.toFixed(0):value>=10?value.toFixed(1):value.toFixed(2);
  return display+" "+units[i];
}

export class TransferManager extends EventTarget{
  constructor(channel,chunkSize){
    super();
    this.channel=channel;
    this.chunkSize=chunkSize;
    this.incoming=null;
    this.outgoing=null;
    this.messageQueue=Promise.resolve();
    this.disposed=false;

    channel.addEventListener("message",event=>{
      if(this.disposed)return;
      const data=event.data;
      this.messageQueue=this.messageQueue
        .then(()=>this.onMessage(data))
        .catch(error=>{this.emit("error",{error})});
    });
  }

  emit(type,detail){if(!this.disposed)this.dispatchEvent(new CustomEvent(type,{detail}))}

  async dispose(){
    this.disposed=true;
    if(this.outgoing){clearTimeout(this.outgoing.offerTimer);this.outgoing.cancelled=true;this.outgoing.wakeCredit?.()}
    const incoming=this.incoming;
    this.incoming=null;
    this.outgoing=null;
    if(incoming?.sink)await incoming.sink.abort();
  }

  async failIncoming(state,error){
    if(this.incoming!==state)return;
    this.incoming=null;
    const reason=error?.message||String(error);
    try{control(this.channel,{t:state.accepted?"cancel":"file-reject",id:state.meta.id,reason})}catch{}
    this.emit("error",{direction:"receive",id:state.meta.id,error});
    try{await state.sink?.abort()}catch{}
  }

  async onMessage(data){
    if(this.disposed)return;
    if(typeof data==="string"){
      await this.onControl(JSON.parse(data));
      return;
    }

    if(data instanceof Blob)data=await data.arrayBuffer();
    if(!(data instanceof ArrayBuffer)||!this.incoming?.accepted)return;

    const state=this.incoming;
    try{
      const offset=state.received;
      if(offset+data.byteLength>state.meta.size)throw new Error("Received data exceeds declared file size.");
      const writeStart=performance.now();
      await state.sink.write(offset,data);
      state.writeWaitMs+=performance.now()-writeStart;
      if(this.incoming!==state||this.disposed)return;
      state.received+=data.byteLength;
      this.progress(state,"receive",state.received);
      if(state.meta.flow===1&&(state.received-state.lastAck>=ACK_INTERVAL||state.received===state.meta.size)){
        state.lastAck=state.received;
        control(this.channel,{t:"file-progress",id:state.meta.id,loaded:state.received});
      }
    }catch(error){await this.failIncoming(state,error)}
  }

  async onControl(message){
    switch(message.t){
      case"benchmark-offer":
      case"file-offer":{
        const benchmark=message.t==="benchmark-offer";
        if(!message.meta||typeof message.meta.id!=="string"||!Number.isSafeInteger(message.meta.size)||message.meta.size<0||(benchmark&&message.meta.size!==BENCHMARK_SIZE))return;
        if(this.incoming||(benchmark&&this.outgoing)||this.outgoing?.meta.benchmark){
          control(this.channel,{t:"file-reject",id:message.meta.id,reason:"busy"});
          return;
        }
        const meta={...message.meta,benchmark};
        if(benchmark){meta.name="네트워크 속도 테스트";meta.type="저장하지 않음"}
        this.incoming={meta,accepted:false,sink:null,received:0,startedAt:0,lastAck:0,lastUi:0,writeWaitMs:0};
        this.emit("incoming",{meta});
        break;
      }

      case"file-accept":
        if(this.outgoing?.meta.id===message.id&&!this.outgoing.accepted){
          clearTimeout(this.outgoing.offerTimer);
          this.outgoing.accepted=true;
          this.outgoing.flow=message.flow===1;
          this.sendChunks().catch(error=>this.emit("error",{error}));
        }
        break;

      case"file-progress":{
        const state=this.outgoing;
        if(state?.flow&&state.meta.id===message.id&&Number.isSafeInteger(message.loaded)&&message.loaded>=state.acknowledged&&message.loaded<=state.offset){
          state.acknowledged=message.loaded;
          state.wakeCredit?.();
          this.progress(state,"send",state.acknowledged);
        }
        break;
      }

      case"file-reject":
        if(this.outgoing?.meta.id===message.id){
          clearTimeout(this.outgoing.offerTimer);
          this.emit("rejected",{id:message.id,reason:message.reason||"declined"});
          this.outgoing=null;
        }
        break;

      case"file-done":{
        const state=this.incoming;
        if(!state||!state.accepted||state.meta.id!==message.id)return;

        try{
          if(state.received!==state.meta.size)throw new Error("Received byte count mismatch: "+state.received+" / "+state.meta.size);
          state.finishing=true;
          this.emit("saving",{direction:"receive",id:state.meta.id});
          const result=await state.sink.finish();
          if(this.incoming!==state||this.disposed)return;
          this.incoming=null;
          try{control(this.channel,{t:"file-received",id:state.meta.id,size:state.received})}catch{}
          this.emit("complete",{direction:"receive",meta:state.meta,result,rate:this.rate(state,state.received),mbps:this.mbps(state,state.received),diagnostics:{writeMs:Math.round(state.writeWaitMs)}});
        }catch(error){await this.failIncoming(state,error)}
        break;
      }

      case"file-received":
        if(this.outgoing?.meta.id===message.id){
          if(message.size!==this.outgoing.meta.size){
            this.emit("error",{error:new Error("Receiver acknowledged a different byte count.")});
            return;
          }
          const meta=this.outgoing.meta;
          this.emit("complete",{direction:"send",meta,rate:this.rate(this.outgoing,meta.size),mbps:this.mbps(this.outgoing,meta.size),diagnostics:this.outgoing.metrics});
          this.outgoing=null;
        }
        break;

      case"cancel":
        if(this.incoming?.meta.id===message.id){
          const state=this.incoming;this.incoming=null;
          this.emit("cancelled",{direction:"receive",id:message.id,reason:message.reason});
          try{await state.sink?.abort()}catch{}
        }
        if(this.outgoing?.meta.id===message.id){
          clearTimeout(this.outgoing.offerTimer);this.outgoing.cancelled=true;this.outgoing.wakeCredit?.();this.outgoing=null;
          this.emit("cancelled",{direction:"send",id:message.id,reason:message.reason});
        }
        break;
    }
  }

  offer(file,benchmark=false){
    if(this.outgoing||(benchmark&&this.incoming)||this.incoming?.meta.benchmark)throw new Error("Another transfer is already active.");
    const meta={id:id(),name:file.name,size:file.size,type:file.type,lastModified:file.lastModified,chunkSize:this.chunkSize,flow:1,benchmark};
    this.outgoing={file,meta,accepted:false,cancelled:false,offset:0,startedAt:0,acknowledged:0,flow:false,lastUi:0,wakeCredit:null,metrics:{readWaitMs:0,bufferWaitMs:0,creditWaitMs:0}};
    const state=this.outgoing;
    control(this.channel,{t:benchmark?"benchmark-offer":"file-offer",meta});
    if(benchmark)state.offerTimer=setTimeout(()=>{
      if(this.outgoing===state&&!state.accepted){this.outgoing=null;try{control(this.channel,{t:"cancel",id:meta.id})}catch{} this.emit("error",{error:new Error("속도 테스트 응답 없음. 상대 기기의 버전을 확인하세요.")})}
    },45000);
    this.emit("offered",{meta});
    return meta;
  }

  offerBenchmark(){
    if(this.incoming||this.outgoing)throw new Error("다른 전송이 진행 중입니다.");
    const data=new Uint8Array(READ_BATCH);
    for(let i=0;i<data.length;i+=65536)crypto.getRandomValues(data.subarray(i,i+65536));
    const source={name:"네트워크 속도 테스트",size:BENCHMARK_SIZE,type:"application/octet-stream",lastModified:Date.now(),
      slice:(start,end)=>({arrayBuffer:async()=>end-start===data.length?data.buffer:data.buffer.slice(0,end-start)})};
    return this.offer(source,true);
  }

  async acceptIncoming(){
    if(!this.incoming||this.incoming.accepted||this.incoming.accepting)return;
    const state=this.incoming;
    state.accepting=true;
    try{
      state.sink=state.meta.benchmark?{kind:"network-test",write:async()=>{},finish:async()=>({kind:"network-test"}),abort:async()=>{}}:await createReceiveSink(state.meta);
      if(this.disposed||this.incoming!==state){await state.sink.abort();return}
      state.accepted=true;
      state.startedAt=performance.now();
      this.emit("sink",{kind:state.sink.kind});
      control(this.channel,{t:"file-accept",id:state.meta.id,flow:state.meta.flow===1?1:0});
    }catch(error){
      if(this.incoming!==state)return;
      if(error?.name==="AbortError"&&!state.accepted){
        this.rejectIncoming("저장 위치 선택 취소");
        this.emit("cancelled",{direction:"receive",id:state.meta.id});
      }else await this.failIncoming(state,error);
    }
  }

  rejectIncoming(reason="declined"){
    const state=this.incoming;
    if(!state)return;
    this.incoming=null;
    try{control(this.channel,{t:"file-reject",id:state.meta.id,reason})}catch{}
    state.sink?.abort().catch(()=>{});
  }

  cancelActive(){
    const active=this.outgoing||this.incoming;
    if(!active||active.finishing)return;
    const activeId=active.meta.id;
    try{control(this.channel,{t:"cancel",id:activeId})}catch{}
    if(this.outgoing?.meta.id===activeId){clearTimeout(this.outgoing.offerTimer);this.outgoing.cancelled=true;this.outgoing.wakeCredit?.();this.outgoing=null;this.emit("cancelled",{direction:"send",id:activeId})}
    if(this.incoming?.meta.id===activeId){const incoming=this.incoming;this.incoming=null;incoming.sink?.abort().catch(()=>{});this.emit("cancelled",{direction:"receive",id:activeId})}
  }

  rate(state,loaded){
    return humanRate(loaded/Math.max(.001,(performance.now()-state.startedAt)/1000));
  }

  mbps(state,loaded){return loaded*8/1e6/Math.max(.001,(performance.now()-state.startedAt)/1000)}

  progress(state,direction,loaded){
    const now=performance.now();
    if(loaded!==state.meta.size&&now-state.lastUi<UI_INTERVAL)return;
    state.lastUi=now;
    this.emit("progress",{direction,id:state.meta.id,loaded,total:state.meta.size,rate:this.rate(state,loaded)});
  }

  async waitForDrain(){
    if(this.channel.bufferedAmount<=HIGH_WATER)return;
    await new Promise((resolve,reject)=>{
      const cleanup=()=>{clearTimeout(timeout);this.channel.removeEventListener("bufferedamountlow",onLow);this.channel.removeEventListener("close",onClose)};
      const onLow=()=>{cleanup();resolve()};
      const onClose=()=>{cleanup();reject(new Error("Data channel closed during transfer."))};
      const timeout=setTimeout(()=>{cleanup();reject(new Error("Data channel stalled while waiting for buffer space."))},30000);
      this.channel.addEventListener("bufferedamountlow",onLow,{once:true});
      this.channel.addEventListener("close",onClose,{once:true});
      if(this.channel.bufferedAmount<=this.channel.bufferedAmountLowThreshold)onLow();
    });
  }

  async waitForCredit(state,bytes){
    while(!state.cancelled&&!this.disposed&&state.flow&&state.offset+bytes-state.acknowledged>RECEIVE_WINDOW){
      await new Promise((resolve,reject)=>{
        const timeout=setTimeout(()=>{state.wakeCredit=null;reject(new Error("Receiver stopped acknowledging data."))},30000);
        state.wakeCredit=()=>{clearTimeout(timeout);state.wakeCredit=null;resolve()};
      });
    }
  }

  async sendChunks(){
    const state=this.outgoing;
    if(!state?.accepted)return;
    state.startedAt=performance.now();

    const read=start=>{
      if(start>=state.file.size)return null;
      const p=state.file.slice(start,Math.min(start+READ_BATCH,state.file.size)).arrayBuffer().then(buffer=>new Uint8Array(buffer));
      p.catch(()=>{});
      return p;
    };
    try{
      let next=read(0);
      while(state.offset<state.file.size){
        if(state.cancelled||this.disposed)return;
        if(this.channel.readyState!=="open")throw new Error("Data channel closed during transfer.");
        const base=state.offset,end=Math.min(base+READ_BATCH,state.file.size);
        const readStart=performance.now();
        const slab=await next;
        state.metrics.readWaitMs+=performance.now()-readStart;
        next=read(end);
        for(let pos=0;pos<slab.length;){
          if(state.cancelled||this.disposed)return;
          if(this.channel.readyState!=="open")throw new Error("Data channel closed during transfer.");
          const chunk=slab.subarray(pos,Math.min(pos+this.chunkSize,slab.length));
          if(state.flow&&state.offset+chunk.byteLength-state.acknowledged>RECEIVE_WINDOW){const t=performance.now();await this.waitForCredit(state,chunk.byteLength);state.metrics.creditWaitMs+=performance.now()-t}
          if(this.channel.bufferedAmount>HIGH_WATER){const t=performance.now();await this.waitForDrain();state.metrics.bufferWaitMs+=performance.now()-t}
          if(state.cancelled||this.disposed)return;
          this.channel.send(chunk);
          pos+=chunk.byteLength;state.offset+=chunk.byteLength;
          if(!state.flow)this.progress(state,"send",Math.max(0,state.offset-this.channel.bufferedAmount));
        }
      }
      if(state.cancelled||this.disposed)return;
      control(this.channel,{t:"file-done",id:state.meta.id});
      this.emit("awaiting-confirmation",{meta:state.meta});
    }catch(error){
      if(!state.cancelled&&!this.disposed){try{control(this.channel,{t:"cancel",id:state.meta.id})}catch{} if(this.outgoing===state)this.outgoing=null;throw error}
    }finally{
      if(state.cancelled&&this.outgoing===state)this.outgoing=null;
    }
  }
}
