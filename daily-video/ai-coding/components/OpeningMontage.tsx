import {makeVisual,Stage,Timed,C,abs} from './Stage';
import {LectureSheet} from '../scenes/Archive';
import {Code} from './Code';
import footage from '../assets/images/archive-frame.png';
export default makeVisual('OpeningMontage',()=> <Stage dark><Timed end={.7}><img src={footage} style={{position:'absolute',width:1450,height:1080,left:235,top:0,objectFit:'cover'}}/></Timed><Timed at={.7} end={1.3}><div style={{...abs,left:400,top:110,transform:'rotate(-3deg)'}}><LectureSheet/></div></Timed><Timed at={1.3} end={2}><Code text={'printf("Hello World");'} x={170} y={330} w={1700} size={105}/></Timed></Stage>,'montage');
