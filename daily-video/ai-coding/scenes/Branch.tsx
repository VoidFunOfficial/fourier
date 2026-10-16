import gate from '../assets/nailong-v5/condition-gate.png';
import {Stage,Appear,Word,Timed,Tape,Draw,C,abs,motion,cue,type SceneViewProps} from '../components/Stage';
import {Code,Terminal} from '../components/Code';
const full='age = 18\nif age >= 18:\n    print("成年")\nelse:\n    print("未成年")';
export function Branch({variant,beats,seconds}:SceneViewProps){
 if(variant==='indent'){
  const colon=cue(beats,144,.5),indent=cue(beats,145,1),group=cue(beats,147,3);
  return <Stage><Code text={'if age >= 18:\n    print("成年")\nelse:\n    print("未成年")'} x={180} y={130} w={1550} size={85} marks={[{line:0,text:':',at:colon,kind:'outline'},...[0,1,2,3].map(i=>({line:1,from:i,to:i+1,at:indent+i*.1,kind:'outline' as const})),{line:1,text:'print("成年")',at:group,kind:'fill'},{line:3,text:'print("未成年")',at:group+.6,kind:'fill'}]}/><Tape x={1210} y={330} at={indent}>四格缩进</Tape><Tape x={1210} y={605} at={group}>属于这个分支</Tape></Stage>;
 }
 if(variant==='read'){
  const rows=[[154,2,'print','print · 输出'],[155,0,'age','age · 年龄'],[156,1,'if','if · 如果'],[157,3,'else','else · 否则']] as const;
  return <Stage><Code text={full} x={110} y={115} w={1140} size={71} marks={rows.map(([p,row,text],i)=>({line:row,text,at:cue(beats,p,1+i*2),end:i<3?cue(beats,p+1,3+i*2):seconds,kind:'fill'}))}/>{rows.map(([p,, ,label],i)=><Timed key={p} at={cue(beats,p,1+i*2)} end={i<3?cue(beats,p+1,3+i*2):seconds}><Tape x={1280} y={670} at={cue(beats,p,1+i*2)}>{label}</Tape></Timed>)}<Terminal x={1280} y={290} w={500} h={290} at={1}>成年</Terminal></Stage>;
 }
 const isElse=variant==='else',start=isElse?cue(beats,137,3):variant==='true'?cue(beats,134,seconds*.6):cue(beats,130,seconds*.65);
 const path=isElse?'M1350 290L1350 380L1620 560L1620 660':'M1350 290L1350 380L1120 560L1120 660';
 const code=isElse?'if age >= 18:\n    print("成年")\nelse:\n    print("未成年")':variant==='true'?'if age >= 18:\n    print("成年")':'if age >= 18:';
 return <Stage><Code text={code} x={90} y={115} w={1040} size={65} marks={[{line:isElse?2:0,text:isElse?'else':'age >= 18',at:start,kind:'fill'},...(variant==='if'?[]:[{line:isElse?3:1,at:start+1.3,kind:'underline' as const}])]}/><Appear x={1120} y={45} w={500}><img src={gate} style={{width:500,height:290,objectFit:'contain'}}/><div style={{...abs,left:100,top:20,width:300,padding:'10px 16px',fontSize:44,textAlign:'center',background:'#fffaf2',color:C.ink,borderRadius:12}}>age ≥ 18</div></Appear><svg style={{...abs,inset:0,width:1920,height:926}}><path d="M1350 290L1350 380L1120 560L1120 660M1350 380L1620 560L1620 660" fill="none" stroke="#bec3ab" strokeWidth="5"/><Draw d={path} color={isElse?C.red:C.olive} at={start} duration={1.3} width={12}/></svg><Word x={1040} y={440} size={36} w={180} color={C.olive}>是</Word><Word x={1650} y={440} size={36} w={180} color={C.red}>否</Word><motion.div animate={[{x:0,y:0,scale:1,offset:0},{x:0,y:-15,scale:.92,offset:.12},{x:0,y:70,scale:1.08,offset:.3},{x:isElse?270:-230,y:250,scale:1,offset:.78},{x:isElse?270:-230,y:350,scale:1,offset:1}]} transition={{delay:start,duration:1.6,ease:'linear'}} style={{...abs,left:1305,top:310,width:90,height:90,borderRadius:45,background:isElse?C.red:C.olive,color:C.paper,fontSize:47,display:'grid',placeItems:'center',boxShadow:'0 8px 0 #22251f20'}}>{isElse?'17':'18'}</motion.div><Tape x={1000} y={790} at={isElse?.4:start+1.5}>成年</Tape><Tape x={1490} y={790} at={isElse?start+1.5:seconds+1} color="#edb197">未成年</Tape>{variant==='if'&&<><Tape x={135} y={420} at={cue(beats,126,1)}>if → 如果</Tape><Word x={145} y={570} size={51} w={900} at={cue(beats,130,seconds*.65)}>年龄 ≥ 18</Word></>}</Stage>;
}
