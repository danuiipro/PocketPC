import { token } from './storage.ts';
import type { FolderWorkspace } from './folder-sync.ts';

type CopyState='running'|'cancelling'|'completed'|'cancelled'|'failed';
type CopyJob={
  id:string; source:string; name:string; folder:string; size:number; bytes:number;
  phase:string; state:CopyState; created:number; finished?:number; error?:string;
};
type Entry={job:CopyJob; binding:string; requestId:string; signature:string; cancel:boolean};
export class CopyError extends Error {
  status:number;
  constructor(status:number,message:string){super(message);this.status=status}
}
// A single bounded worker, no shell commands, and no client-supplied filesystem paths.
export class PcCopies {
  private workspace:FolderWorkspace;
  private entries:Entry[]=[];
  private running:Promise<void>|undefined;
  private stopping=false;
  constructor(workspace:FolderWorkspace){this.workspace=workspace}
  list(){return this.entries.map(entry=>({...entry.job}))}
  private repeated(binding:string,requestId:string,signature:string){
    if(this.stopping)throw new CopyError(503,'PC is shutting down.');
    const previous=this.entries.find(entry=>entry.binding===binding&&entry.requestId===requestId);
    if(previous){
      if(previous.signature!==signature)throw new CopyError(409,'This copy ID was already used.');
      return {...previous.job};
    }
    if(this.running)throw new CopyError(409,'Another PC copy is running. Wait for it to finish.');
  }
  start(id:string,targetId:string,name:string,binding:string,requestId:string,authorized:()=>boolean){
    const signature=JSON.stringify([id,targetId,name]);
    const previous=this.repeated(binding,requestId,signature);
    if(previous)return previous;
    const file=this.workspace.liveInfo(id);
    const target=this.workspace.writeTarget(targetId);
    if(!file||!target)throw new CopyError(404,'Source or writable destination is unavailable.');
    const entry:Entry={binding,requestId,signature,cancel:false,job:{id:token(),source:file.name,name,folder:target.folder,size:file.size,
      bytes:0,phase:'preparing',state:'running',created:Date.now()}};
    return this.run(entry,authorized,async check=>{
      await this.workspace.copyLive(id,targetId,name,check,(bytes,phase)=>{entry.job.bytes=bytes;entry.job.phase=phase});
    });
  }
  startFolder(folderId:string,targetId:string,name:string,binding:string,requestId:string,authorized:()=>boolean){
    const signature=JSON.stringify(['folder',folderId,targetId,name]);
    const previous=this.repeated(binding,requestId,signature);
    if(previous)return previous;
    const target=this.workspace.writeTarget(targetId);
    const source=this.workspace.status.folders.find(folder=>folder.id===folderId);
    if(!target||!source)throw new CopyError(404,'Source or writable destination is unavailable.');
    const entry:Entry={binding,requestId,signature,cancel:false,job:{id:token(),source:source.folder!,name,folder:target.folder,size:0,
      bytes:0,phase:'preparing',state:'running',created:Date.now()}};
    return this.run(entry,authorized,async check=>{
      const result=await this.workspace.copyFolder(folderId,targetId,name,check,(bytes,phase,size)=>{Object.assign(entry.job,{bytes,phase,size})});
      if(result.omitted)entry.job.error=result.omitted+' item(s) were not copied: hidden, unsupported, linked, paused or not indexed.';
    });
  }
  private run(entry:Entry,authorized:()=>boolean,work:(check:()=>boolean)=>Promise<void>){
    this.entries.unshift(entry);
    this.entries=this.entries.slice(0,20);
    const check=()=>!entry.cancel&&!this.stopping&&authorized();
    this.running=(async()=>{
      try{
        await work(check);
        entry.job.state='completed';
        entry.job.bytes=entry.job.size;
        entry.job.phase='done';
      }catch(error){
        let disconnected=false;
        if(!entry.cancel&&!this.stopping){try{disconnected=!authorized()}catch{}}
        entry.job.state=entry.cancel||this.stopping||disconnected?'cancelled':'failed';
        const code=(error as NodeJS.ErrnoException).code;
        const known=[ 'Invalid destination or filename.','Destination changed.','Source changed during copy.',
          'Keep the original file extension.','A file or folder with that name already exists.',
          'Source or writable destination is unavailable.','Copy cancelled or access disconnected.',
          'Copy stopped: file changed or read was incomplete.','Staged copy verification failed.',
          'Destination verification failed.','Staging file changed.','Copy destination changed.',
          'Copy write was incomplete.','A copy is already using this name.','Enable nested folders first.',
          'Choose a destination outside the folder being copied.','PC folder is unavailable or paused.',
          'This folder has more files than PocketPC indexes. Choose a smaller folder.' ];
        entry.job.error=entry.job.state==='cancelled'?'Copy cancelled. Original is unchanged.':
          code==='ENOSPC'?'Not enough free space on the destination volume.':
          code==='EEXIST'?'A file or folder with that name already exists.':
          error instanceof Error && known.includes(error.message)?error.message:'Copy could not finish safely. Check source, destination and available space.';
        const incomplete=(error as {incomplete?:{done:number;total:number}}).incomplete;
        if(incomplete)entry.job.error+=' The new folder is incomplete: '+incomplete.done+' of '+incomplete.total+' files were copied, each of them whole.';
        entry.job.phase='done';
      }finally{entry.job.finished=Date.now()}
    })().finally(()=>{this.running=undefined});
    return {...entry.job};
  }
  cancel(id:string){
    const entry=this.entries.find(item=>item.job.id===id);
    if(!entry)return false;
    if(entry.job.state==='running'){entry.cancel=true;entry.job.state='cancelling'}
    return true;
  }
  stop(){
    this.stopping=true;
    for(const entry of this.entries)if(entry.job.state==='running'||entry.job.state==='cancelling')entry.cancel=true;
    return this.running;
  }
}
