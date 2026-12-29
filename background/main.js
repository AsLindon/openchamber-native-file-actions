// Minimal OpenChamber SDK v1 background-action transport.
(() => {
  const envelope = {channel:"openchamber.sdk",v:1};
  const post = message => parent.postMessage({...envelope,...message},"*");
  let active;
  const actions = new Set(["open-default","reveal-finder"]);
  function finish(ok,error) {
    if (!active) return;
    clearTimeout(active.timer);
    post({type:"action-result",id:active.actionId,payload:ok?{ok:true}:{ok:false,error:String(error).slice(0,300)}});
    active = null;
  }
  window.addEventListener("message", event => {
    if (event.source !== parent) return;
    const m=event.data;
    if (!m || m.channel!==envelope.channel || m.v!==1) return;
    if (m.type==="action" && typeof m.id==="string" && !active) {
      const item=m.payload;
      if (!item || item.kind!=="file" || !actions.has(item.action) ||
          typeof item.directory!=="string" || typeof item.path!=="string") {
        post({type:"action-result",id:m.id,payload:{ok:false,error:"No valid project file selected."}});
        return;
      }
      const requestId="native-file-request";
      active={actionId:m.id,requestId,timer:setTimeout(()=>finish(false,"Local service timed out."),15000)};
      post({type:"service-request",id:requestId,payload:{method:"POST",path:"/action",body:JSON.stringify({action:item.action,directory:item.directory,path:item.path})}});
    } else if (m.type==="result" && active && m.id===active.requestId) {
      if (!m.ok) return finish(false,m.error || "Local service failed.");
      try {
        const response=JSON.parse(m.payload.body);
        finish(m.payload.status===200 && response.ok===true,response.error || "File action failed.");
      } catch { finish(false,"Invalid service response."); }
    }
  });
  post({type:"hello"});
})();
