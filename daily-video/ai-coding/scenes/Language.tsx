import cpu from '../assets/nailong-v5/cpu-helper.png';
import {NailongReaction as Insert} from '../components/Nailong';
import {Stage,Appear,Word,Timed,Tape,Packet,C,Arrow,abs,motion,cue,type SceneViewProps} from '../components/Stage';
import {Code} from '../components/Code';
import rice from '../assets/nailong-v5/rice-student.png';
import student from '../assets/nailong/student-laugh.png';
import machine from '../assets/nailong-v5/language-translator.png';
export function Language({variant,beats,seconds}:SceneViewProps){
 if(variant==='machine'){
 const code=cue(beats,47,4.8),binary=cue(beats,49,10.3);
 return <Stage><Word x={120} y={220} size={55} w={580}>帮我算平均分</Word><Tape x={160} y={140}>中文 / English</Tape><Arrow x1={650} y1={300} x2={825} y2={300} at={code}/><Code text={'sum(scores)\n/ len(scores)'} x={860} y={190} w={930} size={68} at={code} marks={[{text:'scores',at:code+.6,kind:'fill'},{line:1,text:'len(scores)',at:code+1.6,kind:'underline'}]}/><Tape x={920} y={120} at={code+.6}>编程语言</Tape><Arrow x1={1220} y1={430} x2={1220} y2={630} at={binary}/><Appear x={955} y={560} w={620} at={binary+.4}><img src={cpu} style={{width:620,height:320,objectFit:'contain'}}/><div style={{...abs,left:200,top:255,fontSize:42,color:C.ink,background:C.paper,padding:'5px 18px',borderRadius:9}}>CPU</div></Appear>{Array.from({length:10},(_,i)=><Packet key={i} from={[1010+i%3*95,470]} to={[1010+i%3*95,675]} at={binary+.6+i*.62} duration={1.3} color={C.olive}>{i%2?'1011':'0010'}</Packet>)}<Tape x={550} y={545} at={binary+1.3}>机器指令</Tape></Stage>;
 }
 if(variant==='languages'){
 const analogy=cue(beats,61,10.7),feed=cue(beats,62,12.9);
 return <Stage>{['Python','C++','JavaScript'].map((s,i)=><div key={s}><Word x={150} y={175+i*220} size={69} w={550} at={cue(beats,60,4.1)+i*.32}>{s}</Word><Arrow x1={670} y1={230+i*220} x2={1130} y2={465} at={cue(beats,60,4.1)+i*.32+.5} color={C.green}/><Tape x={770} y={175+i*220} at={analogy+i*.3}>{['中文','英文','日文'][i]}</Tape><Packet from={[700,240+i*220]} to={[1210,480]} at={feed+i*.7} duration={1.5} color={C.olive}/></div>)}<Appear x={1210} y={260} w={510} at={2} scale><motion.img src={rice} animate={[{scale:.94,rotate:-4,offset:0},{scale:1.03,rotate:2,offset:.3},{scale:1,rotate:0,offset:1}]} transition={{delay:feed,duration:.75}} style={{width:510,height:440,objectFit:'contain'}}/></Appear><Tape x={1320} y={725} at={feed}>我要吃饭</Tape></Stage>;
 }
 const translate=cue(beats,44,11.1);
 return <Stage><Timed end={translate+.3}><Code text={'Programming\n\nif · for · def · print'} x={240} y={180} w={1500} size={88} marks={[{text:'Programming',at:cue(beats,43,9.1),kind:'underline'}]}/></Timed><Timed at={translate}><Appear x={150} y={320} w={650} at={translate} scale><div style={{fontSize:67,lineHeight:1.5,background:C.paper,color:C.ink,padding:35,transform:'rotate(-3deg)'}}>我想做的事情</div></Appear><Arrow x1={780} y1={440} x2={1070} y2={440} at={translate+.4} color={C.green}/><motion.img src={machine} initial={{scale:.5,rotate:10,opacity:0}} animate={{scale:1,rotate:0,opacity:1}} transition={{delay:translate+.6,duration:.5}} style={{...abs,left:1080,top:190,width:690,height:570,objectFit:'contain'}}/><Packet from={[730,400]} to={[1210,400]} at={translate+1.2} duration={1.4}/><Tape x={1180} y={720} at={translate+1}>告诉电脑怎么做</Tape></Timed></Stage>;
}
