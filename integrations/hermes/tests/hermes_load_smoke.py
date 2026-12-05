"""Load the provider through Hermes' own memory plugin loader in an isolated HERMES_HOME.
Run inside the Hermes container: HERMES_HOME=<temp> python hermes_load_smoke.py
No network, no model, no change to any real profile."""
import json
import os
import sys
import tempfile

sys.path.insert(0, '/opt/hermes')
from agent.memory_provider import MemoryProvider  # noqa: E402
from plugins.memory import find_provider_dir, load_memory_provider  # noqa: E402

home = os.environ['HERMES_HOME']
assert home.startswith('/tmp/'), 'isolated home only'
found = find_provider_dir('recalloom')
assert found and str(found).startswith(home), found
provider = load_memory_provider('recalloom', register_skills=False)
assert isinstance(provider, MemoryProvider), type(provider)
assert provider.name == 'recalloom'
os.environ.update({'RECALLOOM_BASE_URL': 'https://recalloom.invalid', 'RECALLOOM_CLIENT_ID': 'c', 'RECALLOOM_REFRESH_TOKEN': 'r'})
assert provider.is_available()


class Fake:
    def __init__(self):
        self.calls = []

    def call(self, method, path, body=None, timeout=10.0):
        self.calls.append(path)
        return {'items': [], 'rendered': ''} if path == 'context/search' else {'candidateSetId': None, 'accepted': len((body or {}).get('messages', []))}


fake = Fake()
provider._client_override, provider._autostart = fake, False
provider.initialize('smoke', hermes_home=tempfile.mkdtemp(dir=home), platform='cli', agent_context='primary', resumed=False, message_count=0)
provider.on_turn_start(1, 'hi there', previous_message='', model='x', author_id=None, author_name=None, author_is_bot=False)
assert provider.prefetch('hello world', session_id='smoke') == ''
provider.sync_turn('hello world', 'hi', session_id='smoke', messages=[], turn_author=None)
provider.on_pre_compress([])
provider.on_session_end([])
provider.on_session_switch('smoke-2', parent_session_id='smoke', reset=False, reason='compression')
provider.on_memory_write('add', 'memory', 'x', {'write_origin': 'tool'})
assert [t['name'] for t in provider.get_tool_schemas()] == ['recalloom_memory_search', 'recalloom_remember']
assert provider._worker.run_once() == {'uploaded': 2, 'curated': 0}
provider.shutdown()
print(json.dumps({'loaded_from': str(found), 'subclass_of': 'agent.memory_provider.MemoryProvider', 'calls': fake.calls}))
print('PASS Hermes loader smoke: discovered, instantiated, hooks callable with the installed Hermes signatures')
