"""Live synthetic copy test. Uses real Qoder quota, without overriding the configured output limit."""
import argparse
import json
import pathlib
import random
import re
import time
import urllib.error
import urllib.request

def main():
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument('model', choices=['DeepSeek-Flash','DeepSeek-V4-Pro'])
    parser.add_argument('groups', type=int, choices=range(1,196609),metavar='1..196608')
    args = parser.parse_args()
    key = (pathlib.Path.home()/'.local/state/qorder-local/api-key').read_text().strip()
    rng = random.Random(1218)
    content = ' '.join(str(rng.randrange(100,1000)) for _ in range(args.groups))
    prompt = ('This is an exact text reproduction test. Return the text inside <source> verbatim without the tags. '
              'Do not explain, estimate, abbreviate, count or use tools. Output just the data, starting with the first group, in order. '
              'Continue as far as possible.\n<source>'+content+'</source>')
    body = dict(model=args.model,stream=True,thinking=False,messages=[dict(role='user',content=prompt)])
    req = urllib.request.Request('http://127.0.0.1:8317/v1/chat/completions',json.dumps(body).encode(),
         headers={'Authorization':'Bearer '+key,'Content-Type':'application/json'})
    start = time.monotonic()
    result = dict(model=args.model,requested_groups=args.groups,done=False)
    parts = []
    try:
        with urllib.request.urlopen(req,timeout=3700) as r:
            result.update(status=r.status,limit=r.headers.get('X-Qoder-Expected-Max-Tokens'))
            for line in r:
                if line.strip()==b'data: [DONE]':
                    result['done']=True
                elif line.startswith(b'data: {'):
                    event=json.loads(line[6:])
                    if 'error' in event:
                        result['error']=event['error'].get('code')
                    for choice in event.get('choices',[]):
                        if choice.get('finish_reason'):
                            result['reason']=choice['finish_reason']
                        text=choice.get('delta',{}).get('content')
                        if text:
                            if not parts:
                                result['first_content_s']=round(time.monotonic()-start,1)
                            parts.append(text)
    except urllib.error.HTTPError as e:
        result.update(status=e.code,error=json.load(e)['error']['code'],limit=e.headers.get('X-Qoder-Expected-Max-Tokens'))
    answer=''.join(parts).strip()
    prefix=next((i for i,(a,b) in enumerate(zip(content,answer)) if a!=b),min(len(answer),len(content)))
    result.update(elapsed_s=round(time.monotonic()-start,1),chars=len(answer),digit_groups=len(re.findall(r'\b[0-9]{3}\b',answer)),
                  matching_prefix_chars=prefix,exact=answer==content)
    print(json.dumps(result),flush=True)
    if not result['exact'] or not result['done']:
        raise SystemExit(1)
if __name__=='__main__':
    main()
