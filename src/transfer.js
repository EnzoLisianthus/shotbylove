import{createReceiveSink}from"./storage.js?v=0.3.2";
const HIGH_WATER=8*1024*1024;
const READ_BATCH=2*1024*1024;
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
    if(this.outgoing){this.outgoing.cancelled=true;this.outgoing.wakeCredit?.()}
    const incoming=this.incoming;
    this.incoming=null;
    this.outgoing=null;
    if(incoming?.sink)await incoming.sink.abort();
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
    const offset=state.received;
    if(offset+data.byteLength>state.meta.size)throw new Error("Received data exceeds declared file size.");
    await state.sink.write(offset,data);
    if(this.incoming!==state||this.disposed)return;
    state.received+=data.byteLength;

    this.progress(state,"receive",state.received);
    if(state.meta.flow===1&&(state.received-state.lastAck>=ACK_INTERVAL||state.received===state.meta.size)){
      state.lastAck=state.received;
      control(this.channel,{t:"file-progress",id:state.meta.id,loaded:state.received});
    }

  }

  async onControl(message){
    switch(message.t){
      case"file-offer":
        if(this.incoming){
          control(this.channel,{t:"file-reject",id:message.meta.id,reason:"busy"});
          return;
        }
        this.incoming={meta:message.meta,accepted:false,sink:null,received:0,startedAt:0,lastAck:0,lastUi:0};
        this.emit("incoming",{meta:message.meta});
        break;

      case"file-accept":
        if(this.outgoing?.meta.id===message.id&&!this.outgoing.accepted){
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
          this.emit("rejected",{id:message.id,reason:message.reason||"declined"});
          this.outgoing=null;
        }
        break;

      case"file-done":{
        const state=this.incoming;
        if(!state||!state.accepted||state.meta.id!==message.id)return;

        if(state.received!==state.meta.size){
          const received=state.received;
          const expected=state.meta.size;
          await state.sink.abort();
          this.incoming=null;
          this.emit("error",{error:new Error(
            "Received byte count mismatch: "+received+" / "+expected+
            " ("+Math.max(0,expected-received)+" bytes missing)."
          )});
          return;
        }

        const result=await state.sink.finish();
        control(this.channel,{t:"file-received",id:state.meta.id,size:state.received});
        this.emit("complete",{direction:"receive",meta:state.meta,result,rate:this.rate(state,state.received)});
        this.incoming=null;
        break;
      }

      case"file-received":
        if(this.outgoing?.meta.id===message.id){
          if(message.size!==this.outgoing.meta.size){
            this.emit("error",{error:new Error("Receiver acknowledged a different byte count.")});
            return;
          }
          const meta=this.outgoing.meta;
          this.emit("complete",{direction:"send",meta,rate:this.rate(this.outgoing,meta.size)});
          this.outgoing=null;
        }
        break;

      case"cancel":
        if(this.incoming?.meta.id===message.id){
          await this.incoming.sink?.abort();
          this.incoming=null;
          this.emit("cancelled",{direction:"receive",id:message.id});
        }
        if(this.outgoing?.meta.id===message.id){
          this.outgoing.cancelled=true;this.outgoing.wakeCredit?.();this.outgoing=null;
          this.emit("cancelled",{direction:"send",id:message.id});
        }
        break;
    }
  }

  offer(file){
    if(this.outgoing)throw new Error("A file is already being sent.");
    const meta={id:id(),name:file.name,size:file.size,type:file.type,lastModified:file.lastModified,chunkSize:this.chunkSize,flow:1};
    this.outgoing={file,meta,accepted:false,cancelled:false,offset:0,startedAt:0,acknowledged:0,flow:false,lastUi:0,wakeCredit:null};
    control(this.channel,{t:"file-offer",meta});
    this.emit("offered",{meta});
    return meta;
  }

  async acceptIncoming(){
    if(!this.incoming||this.incoming.accepted)return;
    const state=this.incoming;
    state.sink=await createReceiveSink(state.meta);
    if(this.disposed||this.incoming!==state){await state.sink.abort();return}
    state.accepted=true;
    state.startedAt=performance.now();
    this.emit("sink",{kind:state.sink.kind});
    control(this.channel,{t:"file-accept",id:state.meta.id,flow:state.meta.flow===1?1:0});
  }

  rejectIncoming(){
    if(!this.incoming)return;
    control(this.channel,{t:"file-reject",id:this.incoming.meta.id,reason:"declined"});
    this.incoming=null;
  }

  cancelActive(){
    const active=this.outgoing||this.incoming;
    if(!active)return;
    const activeId=active.meta.id;
    control(this.channel,{t:"cancel",id:activeId});
    if(this.outgoing?.meta.id===activeId){this.outgoing.cancelled=true;this.outgoing.wakeCredit?.();this.outgoing=null}
    if(this.incoming?.meta.id===activeId){const incoming=this.incoming;this.incoming=null;incoming.sink?.abort()}
  }

  rate(state,loaded){
    return humanRate(loaded/Math.max(.001,(performance.now()-state.startedAt)/1000));
  }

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

    try{
      while(state.offset<state.file.size){
        if(state.cancelled||this.disposed)return;
        if(this.channel.readyState!=="open")throw new Error("Data channel closed during transfer.");
        const base=state.offset,end=Math.min(base+READ_BATCH,state.file.size);
        const slab=new Uint8Array(await state.file.slice(base,end).arrayBuffer());
        for(let pos=0;pos<slab.length;){
          if(state.cancelled||this.disposed)return;
          if(this.channel.readyState!=="open")throw new Error("Data channel closed during transfer.");
          const chunk=slab.subarray(pos,Math.min(pos+this.chunkSize,slab.length));
          if(state.flow&&state.offset+chunk.byteLength-state.acknowledged>RECEIVE_WINDOW)await this.waitForCredit(state,chunk.byteLength);
          if(this.channel.bufferedAmount>HIGH_WATER)await this.waitForDrain();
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
