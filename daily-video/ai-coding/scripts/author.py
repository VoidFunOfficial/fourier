"""Extract the supplied copy verbatim; create independent Fourier scenes."""
from pathlib import Path
import re,json,hashlib,math
R=Path(__file__).resolve().parents[1]
source=(R/'文案.md').read_bytes(); lines=[]; in_code=False
recorded=json.loads((R/'audio/recording-timing.json').read_text()) if (R/'audio/recording-timing.json').exists() else {}
for line in source.decode().splitlines():
    s=line.strip()
    if s.startswith('```'): in_code=not in_code; continue
    if not s or in_code or s.startswith(('#','【','`')): continue
    lines.append(s)
# Each row is one independent visual argument, never an on-screen chapter title.
plan=[
(0,'Archive','intro','老教学片与课堂投影快速匹配切换'),
(3,'Archive','lab','旧片细节推进，实验器材与噪点特写'),
(7,'Reaction','noise','放大噪点与困惑小鸭反应'),
(9,'Archive','ppt','复刻课堂投影在透视中不断堆高'),
(16,'Reaction','archaeology','C89与C99化作出土标签，困惑反应'),
(20,'AI','web','自然语言变成可见网页，与括号争执切换'),
(24,'Intro','audience','小鸭、代码和用户目标建立联系'),
(28,'Intro','read','环境安装被推开，代码成为可拆解对象'),
(33,'Intro','fear','Python与C++代码围住小鸭，镜头穿入单词'),
(39,'Language','human','符号与人类语言建立可视映射'),
(45,'Language','machine','表达、语言、机器指令逐层接通'),
(52,'Average','sum','四十份成绩合并为总和，再分为四十份'),
(56,'Average','pipeline','数据来源、运算、结果在连续通道中移动'),
(59,'Language','languages','不同语句汇入同一目标'),
(64,'Print','python','拆开print与Hello World，送到终端'),
(72,'Print','syntax','打印机退场，括号收拢文字，引号框定字符串'),
(80,'Print','c','print变为printf，相同输出落入终端'),
(84,'Print','javascript','console与log分解后合并，输出出现'),
(88,'Print','compare','三种写法流向同一个Hello World'),
(93,'Reaction','history','疑问短暂停留，C99课堂镜头回闪'),
(99,'Variable','assign','18沿赋值方向进入age信息盒'),
(106,'Variable','replace','19替换18，旧值离开，名字保持'),
(113,'Variable','names','成绩、名字、年龄分别贴上标签'),
(123,'Branch','if','年龄数据流经18岁判断闸门'),
(131,'Branch','true','条件满足，成年路径点亮'),
(135,'Branch','else','17岁走另一路径，未成年结果出现'),
(143,'Branch','indent','冒号与四格缩进变成清楚的代码归属'),
(151,'Branch','read','代码逐行激活，结果可见'),
(159,'Loop','words','for student in students逐词拆解'),
(168,'Loop','homework','张三李四王五经过检查，未交作业被留下'),
(177,'Loop','repeat','固定检查动作处理整份名单'),
(183,'Loop','collections','名单、数字、图片相继进入同一个遍历动作'),
(189,'Loop','output','名单逐人输出至终端'),
(195,'Loop','thousand','名单扩为千人，循环保持一份，拒绝千次复制'),
(200,'Function','define','def greet(name)与实体功能机器建立对应'),
(207,'Function','hello','Zhang San进入机器，Hello Zhang San出来'),
(211,'Function','call','greet名称固定，Li Si替换输入'),
(218,'Function','complex','相同接口容纳加法、图像与AI计算'),
(226,'Function','camera','相机按钮触发镜头、对焦、成片'),
(233,'Recap','code','三段原文代码逐一回到画面'),
(240,'Recap','meaning','信息、分支、循环、功能重新组装'),
(247,'AI','before','网站、表格、嵌入式对应旧学习路径'),
(255,'AI','prompt','完整原文需求进入AI，代码展开'),
(259,'Reaction','broken','三个逻辑点连锁出错，Disaster Girl反应'),
(263,'AI','review','逐行检查条件、遍历与输出'),
(271,'AI','boundary','59、60、61过闸，修正小于等于的边界'),
(275,'Intro','start','小鸭走近代码，书本压力退出'),
(281,'Recap','practice','原文代码被读、被标注，再提问'),
(290,'Outro','system','简单模块连接成完整的软件城市')]
scenes=[]; total=0
for n,(start,family,variant,goal) in enumerate(plan):
    end=plan[n+1][0] if n+1<len(plan) else len(lines)
    cues=[]; t=0; beats=[]
    for p in range(start,end):
        beats.append({'paragraph':p,'start':t/30,'text':lines[p]})
        # Only split for subtitle legibility, preserving every original character.
        pieces=re.findall(r'.+?[，。！？；：]|.+$',lines[p]); pending=''; chunks=[]
        for part in pieces:
            if pending and len(pending+part)>30: chunks.append(pending);pending=''
            pending+=part
        if pending:chunks.append(pending)
        for j,chunk in enumerate(chunks):
            units=len(re.findall(r'[\u4e00-\u9fff]',chunk))+2.0*len(re.findall(r'[A-Za-z0-9]+',chunk))
            seconds=max(1.2,units/4.7+0.28)
            frames=recorded.get(f'p{p:03d}-{j:02d}',math.ceil(seconds*30))
            cues.append({'id':f'p{p:03d}-{j:02d}','paragraph':p,'text':chunk,'startFrame':t,'durationFrames':frames})
            t+=frames
    sid=f'{n+1:02d}-{family.lower()}-{variant}'
    scenes.append({'id':sid,'family':family,'variant':variant,'goal':goal,'firstParagraph':start,'lastParagraph':end-1,'durationFrames':t,'startFrame':total,'beats':beats,'cues':cues});total+=t
    d=R/'scenes'/sid;d.mkdir(exist_ok=True,parents=True)

    (d/'Visual.tsx').write_text(f'import {{ makeVisual }} from "../../components/Stage.tsx";\nimport {{ {family} }} from "../{family}.tsx";\nexport default makeVisual("{sid}", {family}, "{variant}");\n')
assert ''.join(c['text'] for s in scenes for c in s['cues'])==''.join(lines)
data={'sourceSha256':hashlib.sha256(source).hexdigest(),'fps':30,'width':1920,'height':1080,'timing':'silent editorial estimate; recorded Subtitle audio drives real timing','durationFrames':total,'paragraphCount':len(lines),'scenes':scenes}
(R/'storyboard.json').write_text(json.dumps(data,ensure_ascii=False,indent=2)+'\n')
(R/'audio'/'recordings.json').write_text('{}\n') if not (R/'audio'/'recordings.json').exists() else None
print(f'{len(scenes)} scenes; {len(lines)} unchanged spoken paragraphs; {sum(len(s["cues"]) for s in scenes)} Subtitle cues; {total/30:.1f} seconds')
