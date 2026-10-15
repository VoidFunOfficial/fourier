"""Deterministic bilingual intent expansion; no LLM, OCR or image embedding claims."""
from __future__ import annotations
import re
import unicodedata
from dataclasses import dataclass, asdict

INTENTS = {
    'awkward': ['尴尬', '社死', '脚趾抠地', '无语', 'awkward', 'cringe', 'embarrassed', 'side eye'],
    'confused': ['疑惑', '懵', '看不懂', '黑人问号', 'confused', 'confusion', 'what', 'question'],
    'angry': ['生气', '愤怒', '气死', '暴怒', 'angry', 'rage', 'furious', 'mad'],
    'sad': ['难过', '伤心', '委屈', '哭', 'sad', 'crying', 'cry', 'disappointed'],
    'happy': ['开心', '快乐', '高兴', '笑', 'happy', 'laugh', 'laughing', 'joy'],
    'shocked': ['震惊', '惊讶', '惊呆', '不敢相信', 'shocked', 'surprised', 'surprise', 'unexpected'],
    'tired': ['疲惫', '累', '加班', '困', '崩溃', 'tired', 'exhausted', 'burnout', 'overwhelmed'],
    'fine': ['假装没事', '一切正常', '强颜欢笑', '故作镇定', 'this is fine', 'pretend everything is fine', 'denial'],
    'choice': ['纠结', '选择困难', '二选一', '两难', 'choice', 'dilemma', 'two buttons', 'decision'],
    'distracted': ['分心', '移情别恋', '见异思迁', '诱惑', 'distracted', 'temptation', 'distracted boyfriend'],
    'reject': ['拒绝', '不要', '嫌弃', '不行', 'reject', 'rejection', 'disapprove', 'drake'],
    'success': ['成功', '胜利', '搞定', '得意', '庆祝', 'success', 'winning', 'celebration', 'proud'],
    'sarcasm': ['阴阳怪气', '讽刺', '嘲讽', '反讽', 'sarcasm', 'sarcastic', 'mocking'],
    'waiting': ['等待', '等到花儿', '等不及', 'waiting', 'impatient', 'skeleton'],
    'office': ['老板', '上班', '工作', '打工', '开会', '摸鱼', 'office', 'boss', 'work', 'meeting'],
    'cat': ['猫', '猫咪', 'cat', 'kitten'],
    'dog': ['狗', '狗狗', 'dog', 'doge'],
}
# Searchable human annotations for known template names, not inferred image contents.
TEMPLATE_TAGS = {
 'two buttons': 'choice 纠结 两难 decision',
 'distracted boyfriend': 'distracted temptation 分心 诱惑',
 'drake hotline bling': 'reject choice 拒绝 选择 喜欢 dislike approve',
 'this is fine': 'fine tired 假装没事 崩溃 故作镇定',
 'disaster girl': 'sarcasm success 得意 灾难',
 'woman yelling at a cat': 'angry confused cat 生气 猫 无语',
 'surprised pikachu': 'shocked 震惊 惊讶',
 'waiting skeleton': 'waiting tired 等待',
 'hide the pain harold': 'fine awkward 假装没事 强颜欢笑 尴尬',
 'success kid': 'success happy 成功 庆祝',
 'one does not simply': 'tired 困难 不容易 difficult',
 'batman slapping robin': 'angry reject 生气 拒绝',
 'mocking spongebob': 'sarcasm 阴阳怪气 嘲讽',
 'roll safe think about it': 'sarcasm confused 聪明 反讽',
 'is this a pigeon': 'confused 疑惑 懵',
 'expanding brain': 'confused 聪明 认知 brain',
 'left exit 12 off ramp': 'choice distracted 选择 分心',
 'change my mind': 'choice sarcasm 观点 争论',
 'sad pablo escobar': 'sad waiting 难过 等待',
 'boardroom meeting suggestion': 'office angry 上班 老板 开会',
}
STOP = {'a','an','the','i','me','my','to','of','for','some','find','want','meme','memes','image','images','please','that','when','is','it','with','give','show','one'}

@dataclass(frozen=True)
class QueryPlan:
    original: str
    normalized: str
    language: str
    intents: list[str]
    terms: list[str]
    provider_query: str
    def to_dict(self): return asdict(self)

def clean(text: str) -> str:
    return ' '.join(unicodedata.normalize('NFKC', text).lower().split())

def contains(text: str, term: str) -> bool:
    return term in text if re.search(r'[\u3400-\u9fff]', term) else bool(re.search(r'(?<![a-z0-9])' + re.escape(term) + r'(?![a-z0-9])', text))

def tokens(text: str) -> set[str]:
    text = clean(text)
    result = {w for w in re.findall(r'[a-z0-9]+', text) if w not in STOP}
    for part in re.findall(r'[\u3400-\u9fff]+', text):
        result.add(part)
        result.update(part[i:i+2] for i in range(len(part)-1))
    return result

def normalize(query: str) -> QueryPlan:
    if not isinstance(query, str) or not 1 <= len(query.strip()) <= 500:
        raise ValueError('query must contain 1–500 characters')
    text = clean(query)
    intents = [key for key, aliases in INTENTS.items() if any(contains(text, alias) for alias in aliases)]
    terms = set(tokens(text))
    for key in intents:
        terms.add(key)
        terms.update(INTENTS[key])
    # API operators supplied by the caller are reduced to literal words. Keep
    # cross-language synonyms short enough for X's query limit.
    originals = [t for t in re.findall(r'[a-z0-9]+|[\u3400-\u9fff]+', text) if t not in STOP]
    provider = list(dict.fromkeys(intents + [INTENTS[key][0] for key in intents] + originals))[:10]
    if not provider:
        provider = [re.sub(r'[\"\\\x00-\x1f]', '', text)[:80] or 'meme']
    parts = []
    for word in provider:
        part = '"' + word[:80] + '"'
        if len(' OR '.join(parts + [part])) > 400: break
        parts.append(part)
    return QueryPlan(query, text, 'zh' if re.search(r'[\u3400-\u9fff]', text) else 'en', intents, sorted(terms), ' OR '.join(parts))

def relevance(plan: QueryPlan, text: str) -> tuple[float, list[str]]:
    hay = clean(text)
    found = [t for t in plan.terms if contains(hay, t)]
    score = sum(2 if t in plan.intents else 1 for t in found)
    if plan.normalized in hay: score += 6
    score += len(tokens(plan.normalized) & tokens(hay)) * .5
    return round(float(score), 3), found[:20]

def template_text(name: str) -> str:
    name = clean(name)
    return name + ' ' + ' '.join(tags for title, tags in TEMPLATE_TAGS.items() if title in name)
