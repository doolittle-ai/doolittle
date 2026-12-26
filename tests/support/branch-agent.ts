import { writeFileSync } from "node:fs";
export function writeBranchAgent(file: string) {
  writeFileSync(
    file,
    `#!${process.execPath}
let count=0,session;
const send = o=>console.log(JSON.stringify({jsonrpc:"2.0",...o}));
require("node:readline").createInterface({input:process.stdin}).on("line",line=>{
const {method,id,params,result}=JSON.parse(line);
function update(text,sessionId=session){send({method:"session/update",params:{sessionId,update:{sessionUpdate:"agent_message_chunk",content:{type:"text",text}}}})}
if(method==="initialize")send({id,result:{protocolVersion:1}});
if(method==="session/new" && !params.mcpServers.length && require("node:fs").existsSync(params.cwd)){session=String(++count);send({id,result:{sessionId:session}})}
if(method==="session/prompt"){
 if(params.sessionId!==session||params.prompt.length!==1)process.exit(1);
 const text=params.prompt[0].text;
 update("foreign","unrelated");
 update(text==="identify"?process.pid+"-"+session:text);
 if(text==="wait")return;
 if(text==="permission"){global.pending=id;send({id:99,method:"session/request_permission",params:{sessionId:"fresh",options:[],toolCall:{toolCallId:"test"}}});return;}
 update(" ✓");
 send({id,result:{stopReason:"end_turn"}});
}
if(id===99&&result?.outcome?.outcome==="cancelled"){update(" denied");send({id:global.pending,result:{stopReason:"end_turn"}})}
});`,
    { mode: 0o700, flag: "wx" },
  );
}
