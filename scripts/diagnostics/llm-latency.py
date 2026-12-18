import json,subprocess,sys,time,urllib.request,urllib.parse
cmd=['docker','compose','--env-file','deploy.env','exec','-T','app']
runtime_raw=subprocess.run(cmd+['cat','/data/.runtime-config.json'],capture_output=True,text=True)
runtime=json.loads(runtime_raw.stdout)
def get(key,default=''):
    value=runtime.get(key)
    if value:return value
    value=subprocess.run(cmd+['printenv',key],capture_output=True,text=True).stdout.strip()
    return value or default
base=get('DEEPSEEK_BASE_URL','https://api.deepseek.com/v1').rstrip('/')
if base.endswith('/chat/completions'):base=base[:-len('/chat/completions')]
if urllib.parse.urlsplit(base).hostname!='api.stepfun.com':raise RuntimeError('Unexpected provider; no request sent')
model=get('DEEPSEEK_MODEL_REPLY') or get('DEEPSEEK_MODEL')
key=get('DEEPSEEK_API_KEY')
prompt=open(sys.argv[1],encoding='utf-8').read()
for label,effort in [('configured',get('DEEPSEEK_REASONING')),('low','low')]:
    body={'model':model,'messages':[{'role':'user','content':prompt}],'stream':True,'temperature':float(get('DEEPSEEK_TEMPERATURE','0.8')),'max_tokens':int(get('DEEPSEEK_MAX_TOKENS_REPLY') or get('DEEPSEEK_MAX_TOKENS','8192'))}
    if effort:body['reasoning_effort']=effort
    started=time.monotonic();first=None;full='';reasoning_chars=0;error=None
    try:
        request=urllib.request.Request(base+'/chat/completions',data=json.dumps(body).encode(),headers={'Authorization':'Bearer '+key,'Content-Type':'application/json'})
        with urllib.request.urlopen(request,timeout=55) as response:
            for line in response:
                if time.monotonic()-started>55:raise TimeoutError('overall diagnostic deadline')
                if not line.startswith(b'data: '):continue
                raw=line[6:].strip()
                if raw==b'[DONE]':break
                event=json.loads(raw)
                delta=(event.get('choices')or[{}])[0].get('delta',{})
                reasoning_chars+=len(delta.get('reasoning_content')or'')
                content=delta.get('content')or''
                if content:
                    if first is None:first=round((time.monotonic()-started)*1000)
                    full+=content
    except Exception as e:error=type(e).__name__
    valid=False
    try:valid=bool(json.loads(full).get('content'))
    except Exception:pass
    print(json.dumps({'case':label,'model':model,'reasoning_effort':effort or 'provider-default','first_content_ms':first,'elapsed_ms':round((time.monotonic()-started)*1000),'reasoning_chars':reasoning_chars,'reply_chars':len(full),'valid_reply_json':valid,'error':error}),flush=True)

