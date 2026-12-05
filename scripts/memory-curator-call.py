"""Run prepared Curator prompts through Hermes' auxiliary client (inside the Hermes
container). Keys stay in Hermes' own configuration; nothing secret is printed.
Usage: python memory-curator-call.py <prepared.json> <replies.json> [runs] [model]"""
import json, sys, time
sys.path.insert(0, '/opt/hermes')
from agent.auxiliary_client import call_llm

prepared = json.load(open(sys.argv[1], encoding='utf8'))
runs = int(sys.argv[3]) if len(sys.argv) > 3 else 1
model = sys.argv[4] if len(sys.argv) > 4 else 'gemini-3.8-flash'
out = []
for run in range(1, runs + 1):
    for case in prepared:
        started = time.monotonic()
        item = {'id': case['id'], 'run': run, 'model': model}
        try:
            response = call_llm(task='curator', provider='gemini', model=model, messages=case['prompt']['messages'],
                                temperature=0, max_tokens=2000, timeout=60,
                                reasoning_config={'enabled': True, 'effort': 'low'})
            item['reply'] = response.choices[0].message.content or ''
            usage = getattr(response, 'usage', None)
            if usage is not None:
                item['usage'] = {k: getattr(usage, k) for k in ('prompt_tokens', 'completion_tokens', 'total_tokens') if getattr(usage, k, None) is not None}
        except Exception as error:  # report, never crash the batch
            item['reply'] = ''
            item['error'] = type(error).__name__ + ': ' + str(error)[:200]
        item['ms'] = int((time.monotonic() - started) * 1000)
        out.append(item)
        print(case['id'], run, item['ms'], 'ms', item.get('error', 'ok'), flush=True)
json.dump(out, open(sys.argv[2], 'w', encoding='utf8'), ensure_ascii=False)
