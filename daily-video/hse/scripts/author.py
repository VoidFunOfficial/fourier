from pathlib import Path
import json, re, math
ROOT=Path(__file__).resolve().parents[1]
# User's supplied spoken copy, unchanged; | separates reading beats, not Scenes.
raw=[
('hook','为什么别把自己学窄了？','建立新闻悬念','就在最近，央视采访马斯克。|AI 时代，年轻人到底应该怎么学习？|按理来说，一个天天搞 AI、机器人、自动驾驶的人，|应该告诉你学 AI、学编程。|结果恰恰相反。|他说，尽可能广泛地学习。|科学、工程、人文、艺术，都去了解。|为什么一个正在把 AI 推到最前面的人，|最后却告诉年轻人：|别把自己学窄了？'),
('audience','大一、大二，继续看。','锁定目标观众','如果你是大四，那你可以划走了。|如果你是大三，那你可以删除这个软件了。|该出去干活了。|如果你是大一、大二，继续看。|因为接下来几年，可能是你最后一次能够用极低成本，|重新决定自己未来到底是什么人的机会。'),
('old-world','Domain → Skill → Job','解释旧教育逻辑','过去大学的逻辑其实特别简单。|选一个专业。|学一套知识。|掌握一套工具。|然后毕业，把这套能力卖给某个组织。|专业分类、技能训练、岗位匹配。|这套系统运行了几十年。'),
('commoditization','能力商品化','解释执行能力变便宜','然后 AI 来了。|网站，以前你得学前端、后端、数据库。|现在一句话，Agent 开始写。|视频，以前脚本、分镜、配音、动画、剪辑，|可能需要五个人。|现在可能还是一句话。|代码、建模、数据分析、论文、PPT。|它们没有消失。|但是它们正在越来越便宜。'),
('tools','你永远只是在追 AI。','排除追逐工具的答案','所以很多人的第一反应是：|那我学 AI。|问题是——|AI 本身也是工具。|今天 Prompt Engineering。|明天 Agent。|后天可能 Agent 都不用你搭。|如果你的学习逻辑永远是：|什么工具火，我就去学什么。|那你永远只是在追 AI。|所以问题根本不是：|现在应该学什么？'),
('identity','Holistic Systems Engineer','提出HSE身份','真正的问题是：|当 AI 的能力越来越接近于无穷大，人到底还剩下什么？|这是我认为未来大学生最值得建立的一种身份。'),
('holistic','Holistic','解释系统整体性','注意。|全领域全栈不是：|我会 Python、C++、Blender、STM32、React、PCB。|这叫软件收藏家。|HSE 第一个词叫：|Holistic。|AI 可以帮你写控制代码。|但电机扭矩够不够？|减速比怎么选？|电池顶不顶得住？|结构会不会共振？|传感器会不会漂？|PCB 能不能生产？|BOM 成本多少？|最后用户到底需不需要？|局部问题，AI 都可以回答。|但你必须知道：|这些问题为什么会同时存在。'),
('world-model','World Model','从技能树到知识网络','所以你真正需要建立的，不是一棵 Skill Tree。|而是一张属于自己的：|Knowledge Graph。|也就是你的 World Model。|这就是广域。|不是所有东西都精通。|而是你知道这个世界是怎么连起来的。'),
('depth','Depth','建立专业纵深','但是问题马上来了。|什么都懂一点，不就是什么都不会吗？|对。|所以第二个东西叫：|Depth。|AI 会快速填平八十分以下的大量能力。|普通代码，它会写。|普通设计，它会做。|普通分析，它会做。|真正昂贵的，是最后二十分。|你至少得有几根柱子，扎得足够深。|深到 AI 给你答案的时候，|你有资格说：|等等，这里不对。'),
('network','Breadth × Depth','统一广域和纵深','所以未来的人才既不是单纯的 Generalist，|也不是传统 Specialist。|以前我们说 T-shaped。|后来说 π-shaped。|但我觉得 AI 时代最终更像一张网。|广域让你 Cross-domain Transfer。|纵深让你 First-principles Reasoning。'),
('agents','YOU + AGENTS','重新定义Full Stack','但这还不是最重要的。|因为未来你可能根本不需要自己完成所有事情。|未来的 Full Stack，可能已经不再是：|Frontend + Backend + Database + DevOps。|而是：|Human + Agent + Model + Software|+ Hardware + Data + Physical World。'),
('orchestration','Orchestration','解释编排能力','所以未来非常重要的一种能力叫：|Orchestration。|编排。|目标怎么定义？|怎么拆成 Task Graph？|哪个 Agent 做什么？|Interface 怎么定义？|Workflow 怎么设计？|哪些地方必须 Human-in-the-loop？|AI 可以是你的无限实习生。|但问题是：|实习生可以无限。老板不能是傻子。'),
('judgment','Judgment','从执行转向判断','当 Execution 越来越便宜，|真正昂贵的就变成：|Judgment。|为什么做？|这个需求真的存在吗？|为什么是这个方案？|为什么现在做？|为什么是这个用户？|如果每个人都有一支无限强的军队，|最稀缺的就不是士兵。|而是谁知道军队应该往哪里走。'),
('friction','Physical-world Grounding','让现实约束进入模型','还有一个很多 AI 从业者特别容易忽略的东西。|Physical-world Grounding。|螺丝会滑丝。|电机会烧。|轴承有间隙。|传感器会漂。|通信会丢包。|供应链会断货。|人会拒绝你。|老师不会回你消息。|用户甚至会告诉你：|你做了三个月的东西，|我根本不需要。'),
('projects','Reality Feedback Loop','鼓励真实项目','所以 AI 越强，|我反而越建议大学生走出屏幕。|真的造一台机器人。|真的做一个产品。|真的找十个用户。|真的卖一次东西。|真的组织一次活动。|真的参加一次比赛。|然后看它爆炸。|再把它修好。'),
('meta-learning','Meta-learning','建立大学学习循环','所以如果让我重新定义 AI 时代的大学四年。|我不会只说：|把专业课学完。|你真正应该建立的是一个循环：|这个能力叫：|Meta-learning。|学习如何学习。'),
('modules','专业不是 Identity。','把专业变成可调用能力','到那个时候，别人再问你：|你是什么专业？|机械？|计算机？|AI？|电子？|它们不是你的 Identity。|它们只是你调用的能力。|你的身份是：|Holistic Systems Engineer。'),
('definition','没有哪个领域边界','定义HSE解决问题的方式','面对一个陌生问题。|需要机械？|学。|需要电子？|学。|需要 AI？|调。|需要商业？|理解。|缺人？|Agent。|缺工具？|造。|全领域全栈，不是我什么都会。|而是没有哪个领域边界，|可以轻易阻止我解决一个问题。'),
('callback','该问什么？','回扣新闻答案','所以现在再回来看马斯克那个答案。|为什么一个做 AI 的人，反而让年轻人广泛学习？|因为当答案越来越廉价，|真正昂贵的，是你知不知道该问什么。'),
('finale','Holistic Systems Engineer','完成学生身份转变','AI 越趋近于全能，|人就越不能只剩下一个技能点。|Skill 可以被调用。|Knowledge 可以被检索。|Execution 可以被 Agent 接管。|所以如果你是大一、大二。|四年以后真正决定你价值的，可能已经不是：|“我会什么工作。”|而是——|当一个从来没人教过你的问题突然出现时，|你有没有能力把它解决。|大学四年真正拉开差距的，|可能就是这个。')]
scenes=[];start=0
for i,(slug,title,goal,spoken) in enumerate(raw,1):
    t=.65; cues=[]
    for j,line in enumerate(spoken.split('|')):
        # Approximate silent editorial timing, not an asserted voice duration.
        units=len(re.sub(r'[A-Za-z0-9+\- ]+','',line))+len(re.findall(r'[A-Za-z0-9]+',line))*2
        dur=round(max(1.35,units/5.0+.5)*60)/60
        cues.append(dict(id=f's{i:02d}-line-{j+1:02d}',text=line,start=round(t,3),duration=dur));t+=dur
    duration=math.ceil(t+1.5)
    scenes.append(dict(number=i,id=f'{i:02d}-{slug}',title=title,goal=goal,duration=duration,start=start,cues=cues));start+=duration
(ROOT/'script.json').write_text(json.dumps(dict(title='Holistic Systems Engineer',fps=60,width=1920,height=1080,duration=start,scenes=scenes),ensure_ascii=False,indent=2))
(ROOT/'script.ts').write_text('import data from "./script.json";\nexport const SCENES = data.scenes;\nexport const TOTAL_SECONDS = data.duration;\n')
lines=['# 认知推进分镜表','', '| Scene | 核心任务 | 时间 | 动态表达 |','|---|---|---|---|']
for s in scenes:lines.append(f"| {s['id']} | {s['goal']} | {s['start']}–{s['start']+s['duration']} s | 独立 Scene / 分层 Motion / 字幕节拍 |")
(ROOT/'STORYBOARD.md').write_text('\n'.join(lines)+'\n')
# Machine-readable, stable cue IDs for later subtitle-TTS integration.
(ROOT/'audio/narration-cues.json').write_text(json.dumps({'status':'intentionally_silent','timing':'editorial_estimate','future_mode':'Subtitle content + tts; omit duration and regenerate dependent scene timing','scenes':scenes},ensure_ascii=False,indent=2))
def stamp(t):
    ms=round(t*1000);return f'{ms//3600000:02}:{ms//60000%60:02}:{ms//1000%60:02},{ms%1000:03}'
srt=[]
for s in scenes:
    for cue in s['cues']:
        t=s['start']+cue['start'];srt.append(f"{len(srt)+1}\n{stamp(t)} --> {stamp(t+cue['duration'])}\n{cue['text']}\n")
(ROOT/'output/hse-silent.srt').write_text('\n'.join(srt))
print(f'{len(scenes)} Scenes, {start}s, {start*60} full-resolution frames, {len(srt)} captions')
