const FALLBACK_LIMIT=512*1024*1024;
const WRITE_BATCH=2*1024*1024;
function safeTempName(){return".shotbylove-"+crypto.randomUUID()+".part"}
class MemorySink{
  constructor(meta){this.meta=meta;this.parts=[];this.kind="memory"}
  async open(){if(this.meta.size>FALLBACK_LIMIT)throw new Error("이 브라우저에서 안전하게 저장할 수 없는 대용량 파일입니다. PC Chrome/Edge에서 직접 저장하세요.")}
  async write(_offset,data){this.parts.push(data)}
  async finish(){const blob=new Blob(this.parts,{type:this.meta.type||"application/octet-stream"});this.parts=[];return{blob,kind:this.kind,cleanup:async()=>{}}}
  async abort(){this.parts=[]}
}
class StreamingSink{
  constructor(meta){this.meta=meta;this.handle=null;this.writable=null;this.parts=[];this.pendingSize=0;this.pendingOffset=0;this.writeTail=Promise.resolve();this.pendingWrites=[];this.writeError=null;this.aborted=false}
  async write(offset,data){
    if(this.aborted)throw new Error("Receive sink closed");
    if(this.writeError)throw this.writeError;
    if(!this.pendingSize)this.pendingOffset=offset;
    this.parts.push(data);this.pendingSize+=data.byteLength;
    if(this.pendingSize>=WRITE_BATCH)await this.flush();
  }
  async flush(){
    if(!this.pendingSize)return;
    const blob=new Blob(this.parts),position=this.pendingOffset;
    this.parts=[];this.pendingSize=0;
    const job=this.writeTail.then(()=>{if(!this.aborted)return this.writable.write({type:"write",position,data:blob})});
    job.catch(error=>{this.writeError=error});
    this.writeTail=job;this.pendingWrites.push(job);
    if(this.pendingWrites.length>=2)await this.pendingWrites.shift();
  }
  async finish(){await this.flush();await this.writeTail;this.pendingWrites=[];if(this.aborted)throw new Error("저장이 취소되었습니다.");await this.writable.close()}
  async abort(){this.aborted=true;this.parts=[];this.pendingSize=0;try{await this.writeTail}catch{}this.pendingWrites=[];try{await this.writable?.abort()}catch{}}
}
class DirectSink extends StreamingSink{
  constructor(meta){super(meta);this.kind="direct"}
  async open(){
    const suggestedName=String(this.meta.name||"download").replace(/[\\/:*?"<>|\x00-\x1f]/g,"_").slice(0,240)||"download";
    // Call the picker before any asynchronous storage work, while user activation is available.
    this.handle=await window.showSaveFilePicker({suggestedName});
    this.writable=await this.handle.createWritable({keepExistingData:false});
  }
  async finish(){await super.finish();return{kind:this.kind,saved:true}}
}
class OpfsSink extends StreamingSink{
  constructor(meta){super(meta);this.kind="opfs";this.root=null;this.name=safeTempName();this.created=false}
  async open(){this.root=await navigator.storage.getDirectory();this.handle=await this.root.getFileHandle(this.name,{create:true});this.created=true;this.writable=await this.handle.createWritable()}
  async finish(){await super.finish();const file=await this.handle.getFile();return{blob:file,kind:this.kind,cleanup:async()=>{try{await this.root.removeEntry(this.name)}catch{}}}}
  async abort(){await super.abort();if(this.created)try{await this.root.removeEntry(this.name)}catch{}}
}
function gib(bytes){return (bytes/1024**3).toFixed(2)+" GiB"}
export async function createReceiveSink(meta){
  if(typeof window!=="undefined"&&typeof window.showSaveFilePicker==="function"){
    const sink=new DirectSink(meta);
    try{await sink.open();return sink}catch(error){await sink.abort();throw error}
  }
  if(navigator.storage?.getDirectory){
    let estimate;
    try{estimate=await navigator.storage.estimate?.()}catch{}
    if(Number.isFinite(estimate?.quota)&&Number.isFinite(estimate?.usage)){
      const available=Math.max(0,estimate.quota-estimate.usage);
      if(meta.size>available){
        if(meta.size<=FALLBACK_LIMIT){const sink=new MemorySink(meta);await sink.open();return sink}
        throw new DOMException("브라우저 저장공간 부족: 필요 "+gib(meta.size)+", 예상 가능 "+gib(available)+". PC Chrome/Edge에서 직접 저장하세요.","QuotaExceededError");
      }
    }
    const sink=new OpfsSink(meta);
    try{await sink.open();return sink}catch(error){await sink.abort();if(meta.size>FALLBACK_LIMIT)throw error}
  }
  const sink=new MemorySink(meta);await sink.open();return sink;
}
