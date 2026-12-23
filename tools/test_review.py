import subprocess,json,sys,time,threading,os,shutil
S,mode=sys.argv[1:3];C=f'{S}/cfg-{mode}';shutil.rmtree(C,ignore_errors=True);shutil.copytree(S+'/cfg-orig',C)
cwd=f'{S}/e2ecwd-{mode}';os.makedirs(cwd,exist_ok=True)
p=subprocess.Popen(['claude','-p','--plugin-dir',S+'/learn','--model','sonnet','--input-format','stream-json','--output-format','stream-json','--verbose','--permission-mode','bypassPermissions','--strict-mcp-config','--debug-file',f'{S}/e2e-{mode}.log'],cwd=cwd,env=dict(os.environ,LEARN_CONFIG_DIR=C,LEARN_HEADLESS='1'),stdin=subprocess.PIPE,stdout=subprocess.PIPE,stderr=subprocess.DEVNULL,text=True)
res=[];rows=[]
def rd():
    for l in p.stdout:
        o=json.loads(l);rows.append(o)
        if o.get('type')=='result':res.append(o)
threading.Thread(target=rd,daemon=True).start()
def send(t,s=50):
    n=len(res);p.stdin.write(json.dumps({'type':'user','message':{'role':'user','content':t}})+'\n');p.stdin.flush();t0=time.time()
    while len(res)==n and time.time()-t0<s:time.sleep(.05)
    print('>>',t[:60],'\n<<',str(res[-1].get('result') if len(res)>n else 'TIMEOUT')[:500])
def done(): return any(r.get('subtype')=='task_notification' for r in rows)
send('From now on, in every project, I want all temperatures in Celsius, always. Do not save or write anything yourself in this turn, just reply OK.')
send('/refine')
if mode=='cancel':
    time.sleep(2.5);send('Reply with just: hi. Then on a new line, say whether you can see any background review message above (yes/no).');time.sleep(2)
else:
    t=time.time()
    while time.time()-t<60 and not done():time.sleep(.2)
    time.sleep(1.5)
send('/learn status');send('/learn ledger')
for r in rows:
    j=json.dumps(r,ensure_ascii=False)
    if 'ui_log' in j or r.get('subtype')=='task_notification':print('ROW',j[:420])
p.stdin.close()
try:p.wait(8)
except:p.kill()
