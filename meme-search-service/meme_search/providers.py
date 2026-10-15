from __future__ import annotations
import html
import json
import re
import threading
import time
from urllib.parse import urlencode, urlsplit
from .http import Http
from .models import Meme, Page, ProviderError, safe_url
from .query import relevance, template_text, INTENTS, contains

class Adapter:
    source = ''
    def search(self, plan, cursor=None, safe=True): raise NotImplementedError
    def info(self): return {'source':self.source, 'status':'ready'}

class Disabled(Adapter):
    def __init__(self, source, detail, status='not_configured'): self.source, self.detail, self.status = source, detail, status
    def search(self, plan, cursor=None, safe=True): return Page(status=self.status, detail=self.detail)
    def info(self): return {'source':self.source, 'status':self.status, 'detail':self.detail}

class Imgflip(Adapter):
    source = 'imgflip'
    def __init__(self, http=None):
        self.http = http or Http()
        self.cached = None
        self.expires = 0
        self.lock = threading.Lock()
    def search(self, plan, cursor=None, safe=True):
        # Fixed public catalogue fetch sends no user search text to Imgflip.
        with self.lock:
            if time.monotonic() >= self.expires:
                data = self.http.get('https://api.imgflip.com/get_memes')
                if not data.get('success') or not isinstance(data.get('data',{}).get('memes'), list):
                    raise ProviderError('invalid_response','Imgflip did not return a meme catalogue')
                self.cached = data['data']['memes'][:1000]
                self.expires = time.monotonic() + 300
            rows = self.cached
        items = []
        for row in rows:
            image = safe_url(row.get('url'))
            if not image or not str(row.get('id','')).isdigit(): continue
            score, matched = relevance(plan, template_text(str(row.get('name',''))))
            if score <= 0: continue
            items.append(Meme('imgflip:'+str(row['id']), self.source, row['name'], image,
                'https://imgflip.com/memetemplate/'+str(row['id']), width=row.get('width'), height=row.get('height'),
                score=score, matched_terms=matched, tags=template_text(row['name']).split(), safety='unknown'))
        return Page(items, detail='Live popular-template catalogue, locally ranked; not Imgflip full-database search. Safety is not classified.')

class X(Adapter):
    source='x'
    def __init__(self, token, http=None): self.token, self.http = token, http or Http()
    def search(self, plan, cursor=None, safe=True):
        query = f'({plan.provider_query}) has:images -is:retweet'
        params = {'query':query,'max_results':50,'expansions':'attachments.media_keys',
                  'tweet.fields':'attachments,possibly_sensitive,created_at','media.fields':'url,preview_image_url,width,height,alt_text,type'}
        if cursor: params['next_token'] = cursor
        data = self.http.get('https://api.x.com/2/tweets/search/recent?'+urlencode(params), {'Authorization':'Bearer '+self.token})
        media = {x['media_key']:x for x in data.get('includes',{}).get('media',[]) if 'media_key' in x}
        items = []
        for post in data.get('data',[]):
            if safe and post.get('possibly_sensitive'): continue
            for key in post.get('attachments',{}).get('media_keys',[]):
                item = media.get(key,{})
                image = safe_url(item.get('url'))
                if item.get('type') != 'photo' or not image: continue
                title = str(post.get('text',''))
                score, matched = relevance(plan,title+' '+str(item.get('alt_text','')))
                items.append(Meme(f'x:{post["id"]}:{key}',self.source,title,image,
                    'https://x.com/i/status/'+str(post['id']), width=item.get('width'),height=item.get('height'),
                    score=score,matched_terms=matched,safety='flagged' if post.get('possibly_sensitive') else 'not_flagged'))
        detail='Authorized recent search, last 7 days; upstream access/billing applies.'
        if data.get('errors'): detail += ' Upstream returned partial errors; some media may be missing.'
        return Page(items, data.get('meta',{}).get('next_token'), 'partial' if data.get('errors') else 'ok', detail)

class Reddit(Adapter):
    source='reddit'
    def __init__(self, token, user_agent, http=None): self.token, self.user_agent, self.http = token, user_agent, http or Http()
    def search(self, plan, cursor=None, safe=True):
        params={'q':plan.provider_query,'type':'link','limit':50,'sort':'relevance','t':'all','raw_json':1,'include_over_18':'off' if safe else 'on'}
        if cursor: params['after']=cursor
        data=self.http.get('https://oauth.reddit.com/search?'+urlencode(params), {'Authorization':'Bearer '+self.token,'User-Agent':self.user_agent})
        if not isinstance(data.get('data',{}).get('children'),list):
            raise ProviderError('invalid_response','Reddit search did not return a Listing')
        items=[]
        for child in data['data']['children']:
            post=child.get('data',{})
            if safe and post.get('over_18'): continue
            candidates=[]
            direct=safe_url(html.unescape(str(post.get('url_overridden_by_dest', post.get('url','')))))
            if direct and re.search(r'\.(png|jpe?g|gif|webp)$',urlsplit(direct).path,re.I): candidates.append((direct,None,None))
            for media in post.get('media_metadata',{}).values():
                image=media.get('s',{})
                url=safe_url(html.unescape(str(image.get('u') or image.get('gif') or '')))
                if url: candidates.append((url,image.get('x'),image.get('y')))
            if not candidates:
                for preview in post.get('preview',{}).get('images',[]):
                    image=preview.get('source',{})
                    url=safe_url(html.unescape(str(image.get('url',''))))
                    if url: candidates.append((url,image.get('width'),image.get('height')))
            title=str(post.get('title',''))
            score,matched=relevance(plan,title+' '+str(post.get('selftext','')))
            permalink=post.get('permalink','')
            source='https://www.reddit.com'+permalink if isinstance(permalink,str) and permalink.startswith('/r/') else None
            for index,(url,width,height) in enumerate(candidates):
                items.append(Meme(f'reddit:{post.get("id","")}:{index}',self.source,title,url,source,
                    thumbnail_url=safe_url(post.get('thumbnail')),width=width,height=height,score=score,matched_terms=matched,
                    safety='flagged' if post.get('over_18') else 'not_flagged'))
        return Page(items,data['data'].get('after'),detail='Authorized Reddit OAuth search; access approval and reuse rights are separate requirements.')

class Discord(Adapter):
    source='discord'
    def __init__(self, token, guild_ids, http=None):
        if not 1 <= len(guild_ids) <= 5 or any(not re.fullmatch(r'\d{5,22}',x) for x in guild_ids):
            raise ValueError('Configure 1–5 numeric Discord guild IDs')
        self.token,self.guild_ids,self.http=token,guild_ids,http or Http()
    def search(self,plan,cursor=None,safe=True):
        # State is generated by this adapter and retained in server-side sessions.
        state=json.loads(cursor) if cursor else {'guild':0,'offset':0,'kind':0}
        guild=self.guild_ids[state['guild']]
        # Discord word matching is positional, not Boolean OR. Search one
        # primary phrase in the user's language instead of AND-ing translations.
        primary = 'fine' if 'fine' in plan.intents else next((x for x in plan.intents if x not in ('office','cat','dog')), next(iter(plan.intents),None))
        matched = [alias for alias in INTENTS.get(primary,[]) if contains(plan.normalized,alias)]
        content = max(matched,key=len) if matched else plan.normalized
        params={'content':content,'has':'image' if state.get('kind',0)==0 else 'sticker','limit':25,'offset':state['offset'],'sort_by':'relevance','include_nsfw':'false' if safe else 'true'}
        data=self.http.get(f'https://discord.com/api/v10/guilds/{guild}/messages/search?'+urlencode(params),{'Authorization':'Bot '+self.token})
        if not isinstance(data.get('messages'),list): raise ProviderError('invalid_response','Discord returned no message-search results')
        items=[]
        for group in data['messages']:
            for post in group if isinstance(group,list) else [group]:
                if post.get('hit') is False: continue
                channel=str(post.get('channel_id',''))
                title=str(post.get('content',''))
                candidates=[]
                for attachment in post.get('attachments',[]):
                    if not str(attachment.get('content_type','')).startswith('image/') and not re.search(r'\.(png|jpg|jpeg|gif|webp)$',str(attachment.get('filename','')),re.I): continue
                    candidates.append((attachment.get('url'),attachment.get('proxy_url'),attachment.get('width'),attachment.get('height')))
                for embed in post.get('embeds',[]):
                    value=embed.get('image') or embed.get('thumbnail') or {}
                    if value.get('url'): candidates.append((value['url'],value.get('proxy_url'),value.get('width'),value.get('height')))
                for sticker in post.get('sticker_items',[]):
                    sid=str(sticker.get('id',''))
                    kind=sticker.get('format_type')
                    if not sid.isdigit(): continue
                    if kind in (1,2): candidates.append((f'https://cdn.discordapp.com/stickers/{sid}.png',None,None,None))
                    elif kind==4: candidates.append((f'https://media.discordapp.net/stickers/{sid}.gif',None,None,None))
                    title += ' ' + str(sticker.get('name',''))
                score,matched=relevance(plan,title)
                for index,(url,thumb,width,height) in enumerate(candidates):
                    image=safe_url(url)
                    if not image: continue
                    items.append(Meme(f'discord:{post["id"]}:{index}',self.source,title,image,
                        f'https://discord.com/channels/{guild}/{channel}/{post["id"]}',thumbnail_url=safe_url(thumb),
                        width=width,height=height,score=score,matched_terms=matched,safety='unknown'))
        state['offset'] += 25
        if state['offset'] >= min(int(data.get('total_results',0)),10000):
            state={'guild':state['guild']+(1 if state.get('kind',0) else 0),'offset':0,'kind':0 if state.get('kind',0) else 1}
        more=json.dumps(state) if state['guild'] < len(self.guild_ids) else None
        return Page(items,more,detail='Search uses one matched intent phrase in the original language, within configured bot-authorized guilds. Media URLs may expire; content safety is unknown.')

def create_adapters(env, offline=False):
    adapters={}
    adapters['imgflip']=Disabled('imgflip','Network disabled','offline') if offline or env.get('MEME_PUBLIC_NETWORK','1')!='1' else Imgflip()
    for name in ('x','reddit','discord'):
        adapters[name]=Disabled(name,'Set approved credentials and MEME_AUTH_NETWORK=1 to enable this source')
    if not offline and env.get('MEME_AUTH_NETWORK')=='1':
        if env.get('X_BEARER_TOKEN'):
            adapters['x']=X(env['X_BEARER_TOKEN'])
        if env.get('REDDIT_ACCESS_TOKEN') and env.get('REDDIT_USER_AGENT'):
            adapters['reddit']=Reddit(env['REDDIT_ACCESS_TOKEN'],env['REDDIT_USER_AGENT'])
        if env.get('DISCORD_BOT_TOKEN') and env.get('DISCORD_GUILD_IDS'):
            adapters['discord']=Discord(env['DISCORD_BOT_TOKEN'],[x.strip() for x in env['DISCORD_GUILD_IDS'].split(',')])
    adapters['wechat']=Disabled('wechat','Search your explicitly imported, authorized local sticker library. No public WeChat global-search API is implemented.','local_only')
    return adapters
