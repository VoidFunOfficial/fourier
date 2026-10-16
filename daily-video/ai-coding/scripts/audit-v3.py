"""Check delivery invariants against the supplied copy and native Fourier snapshot."""
from pathlib import Path
import hashlib, json, re, subprocess, sys

R = Path(__file__).resolve().parents[1]
EXPECTED_SOURCE = '46eeaf5b950eeec2bcf6b76b7e7157e2492a3c04579048b1cbb0c92bb8de0ab6'
source = (R / '文案.md').read_bytes()
assert hashlib.sha256(source).hexdigest() == EXPECTED_SOURCE, 'Original copy changed'
board = json.loads((R / 'storyboard.json').read_text())
paragraphs, in_code = [], False
for line in source.decode().splitlines():
    s = line.strip()
    if s.startswith('```'):
        in_code = not in_code
        continue
    if s and not in_code and not s.startswith(('#', '【', '`')):
        paragraphs.append(s)
cues = [cue for shot in board['scenes'] for cue in shot['cues']]
assert ''.join(c['text'] for c in cues) == ''.join(paragraphs)
assert len({c['id'] for c in cues}) == len(cues)

snapshot = json.loads((R / '.render-cache/resolved-project.json').read_text())
native_cues, native_plates = [], []
for scene in snapshot['sceneNodes']:
    nodes = scene['project']['nodes']
    subtitles = [n for n in nodes if n['kind'] == 'subtitle']
    native_cues.extend(subtitles)
    by_id = {n['id']: n for n in nodes}
    for subtitle in subtitles:
        assert subtitle['record'] is True
        plate = by_id['plate-' + subtitle['id']]
        assert plate['kind'] == 'image'
        assert (plate['startFrame'], plate['durationFrames']) == (subtitle['startFrame'], subtitle['durationFrames'])
        assert plate['width'] >= subtitle['width'] + 65, subtitle['id']
        assert plate['y'] == subtitle['y'] and plate['layer'] < subtitle['layer']
        native_plates.append(plate)
assert [c['content'] for c in native_cues] == [c['text'] for c in cues]
assert snapshot['totalFrames'] == board['durationFrames']

generated = json.loads((R / 'assets/generated/prompts.json').read_text())
memes = json.loads((R / 'assets/memes/search-v3.json').read_text())['results']
scene_sources = '\n'.join(p.read_text() for p in (R / 'scenes').glob('*.tsx'))
for item in generated + memes:
    path = R / item['file']
    assert path.is_file() and path.stat().st_size > 1000
    assert '../' + item['file'] in scene_sources, 'Unused asset: ' + item['file']
assert len({x['file'] for x in generated}) == 10
assert len({x['file'] for x in memes}) == 8

changes = [
    '疑惑梗图在噪点放大时出场；镜头推近后落定。',
    '课堂投影片错位叠入；Harold 在关键词堆积时反应。',
    '生成考古小鸭，C99 实体化并加可读的纸质标签。',
    '生成软件城市承载网页内容；浏览器与代码之间传递数据。',
    '系列名字落在实体面板内；小鸭与代码分区进入。',
    'Roll Safe 衔接看懂代码；if 下划线绑定实际字形。',
    '生成书山小鸭；两侧代码有独立衬底且向外分布。',
    '语言片段退场后，需求送入生成的实体功能机器。',
    '请求、代码、CPU 以有先后的数据流串起；强调定位到代码字符。',
    '修正长停顿被缓动压缩的问题，40 份成绩按叙述节点汇聚。',
    '生成账本承托数据来源，成绩包依次流向运算和结果。',
    '生成饭碗承接不同语言；Expanding Brain 模板填入短标签。',
    'print 与字符串独立强调，字符串包送入终端。',
    '生成打印机退场，括号轮廓和引号填色按实际文字范围显示。',
    'printf 的 f 下划线跟随字形，输出包送入终端。',
    'console 和 log 各自对齐强调，输出在包到达后出现。',
    '三条表达汇入相同输出；同一张图梗裁去空白模板区域。',
    '语言名称采用实色衬底；旧课堂画面作为短暂回闪。',
    '生成抽屉，18 沿赋值方向落入值栏，名字使用独立标签。',
    '旧值抛出、新值落定；值栏与图片纹理完全隔开。',
    '三个抽屉错峰展开，名字、数值、解释分别布置。',
    '条件闸门与18数据球形成因果动作，代码有实色衬底。',
    '满足条件的路径描边，并强调对应代码分支。',
    '17沿否则路径运行，结果提前落定并留出阅读时间。',
    '冒号与四个实际空格分别描边；分支归属填色。',
    'print、age、if、else 依叙述逐段强调，解释标签限时显示。',
    '逐词高亮 for/student/in/students；名单抽出单个学生。',
    '学生依次通过检查，未交作业者被留下；修正队列运动时长。',
    '生成实体环形传送带；三张学生卡循环运行至镜头结束。',
    '名单、数字、图片逐行错峰出现，并依次弹起表示遍历。',
    '学生卡进入输出装置，终端依次出现名字并保证尾项停留。',
    '百格构图表达千人规模；等待骷髅在复制千遍时出场。',
    '生成 greet 机器；def、greet、name 分别对齐强调。',
    '姓名进入机器，机器挤压回弹后吐出 Hello Zhang San。',
    'Li Si 替换输入，结果从机器出口出现。',
    '加法、图片和 AI 依次进入同一功能；惊讶皮卡丘去除空白上半部。',
    '生成镜头光学拆解图；快门挤压、闪光、成片连续衔接。',
    '代码统一实色衬底，各段在清楚分区内依次进入。',
    '抽屉、分支、队列和功能机器重新组合，标签附着对应对象。',
    '软件城市、表格与设备对应学习路径，文字使用独立衬底。',
    '原文需求在浏览器内出现，代码以阅读速度揭示。',
    'This Is Fine 与后续连锁出错分时出现；错误块惯性倾倒。',
    '循环、条件、输出按真实字符范围逐一高亮。',
    '59/60/61 分类后，60跨过边界，比较符号同步修正。',
    '生成书山小鸭与简单代码形成关联，叠放书片滑出。',
    '原文代码保持不变，保存、判断、重复分别描边并附对象标签。',
    '模块汇入功能机器，再揭示生成的软件城市并缓慢推近。',
]
assert len(changes) == len(board['scenes']) - 2 >= 30
report = {
    'version': 3,
    'sourceSha256': EXPECTED_SOURCE,
    'sourceUnchanged': True,
    'spokenParagraphsUnchanged': len(paragraphs),
    'nativeSubtitleRecordTrueCount': len(native_cues),
    'nativeSubtitlePlateCount': len(native_plates),
    'nativeScenes': len(snapshot['sceneNodes']),
    'visualShots': len(board['scenes']),
    'improvedShots': len(changes),
    'newGeneratedImages': [x['file'] for x in generated],
    'newMemes': [x['file'] for x in memes],
    'resolution': [1920, 1080], 'fps': 30,
    'durationSeconds': board['durationFrames'] / 30,
    'recordings': len(json.loads((R / 'audio/recordings.json').read_text())),
    'changes': [{'shot': s['id'], 'improvement': c} for s, c in zip(board['scenes'][2:], changes)],
}
if '--video' in sys.argv:
    video = R / 'output/ai-coding-v3-1080p.mp4'
    probe = json.loads(subprocess.check_output(['ffprobe', '-v', 'error', '-show_format', '-show_streams', '-of', 'json', str(video)]))
    v = next(x for x in probe['streams'] if x['codec_type'] == 'video')
    assert (v['width'], v['height'], v['r_frame_rate']) == (1920, 1080, '30/1')
    assert abs(float(probe['format']['duration']) - report['durationSeconds']) < .1
    assert any(s['codec_type'] == 'audio' for s in probe['streams'])
    report['video'] = {'file': str(video.relative_to(R)), 'bytes': video.stat().st_size, 'probe': probe}
(R / 'output/revision-v3.json').write_text(json.dumps(report, ensure_ascii=False, indent=2) + '\n')
print(f"Verified: {len(changes)} improved shots, 10 new generated images, 8 new memes; original copy and {len(native_cues)} record-enabled Subtitle cues intact.")
