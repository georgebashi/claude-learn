import subprocess,json,sys,time,threading,os,datetime as D
S=sys.argv[1];C=S+'/cfgcur';now=time.time()
iso=lambda d:D.datetime.fromtimestamp(now-d*86400,D.timezone.utc).isoformat().replace('+00:00','Z')
rows={};usage={}
def sk(n,created,used=None,**k):
    os.makedirs(f'{C}/skills/{n}/references',exist_ok=True)
    open(f'{C}/skills/{n}/SKILL.md','w').write(f'---\nname: {n}\ndescription: d\n---\nbody {n}\n');open(f'{C}/skills/{n}/references/r.md','w').write('ref')
    if created is not None: rows[n]=dict(created_by='agent',created_at=iso(created),state='active',**k)
    if used is not None: usage[n]={'usageCount':1,'lastUsedAt':int((now-used*86400)*1000)}
sk('old-unused',40);sk('old-recently-used',90,2);sk('mid',20);sk('fresh',1);sk('pinned-old',90,pinned=True);sk('locked-old',90,locked=True);sk('yours-old',None,300)
os.makedirs(C+'/learn',exist_ok=True)
json.dump({'skills':rows,'curator':{}},open(C+'/learn/usage.json','w'));json.dump({'skillUsage':usage},open(C+'/.claude.json','w'))
os.makedirs(S+'/curcwd',exist_ok=True)
def run(cmds):
    p=subprocess.Popen(['claude','-p','--plugin-dir',S+'/learn','--model','haiku','--input-format','stream-json','--output-format','stream-json','--verbose','--strict-mcp-config'],cwd=S+'/curcwd',env=dict(os.environ,LEARN_CONFIG_DIR=C),stdin=subprocess.PIPE,stdout=subprocess.PIPE,stderr=subprocess.DEVNULL,text=True)
    out=[]
    for c in cmds:
        p.stdin.write(json.dumps({'type':'user','message':{'role':'user','content':c}})+'\n');p.stdin.flush()
        for l in p.stdout:
            o=json.loads(l)
            if o.get('type')=='result': out.append(o['result']);print('>>',c,'\n',o['result']);break
    p.stdin.close();p.wait(10);return out
ls=lambda:sorted(os.listdir(C+'/skills'))
good=open(C+'/.claude.json').read()
open(C+'/.claude.json','w').write('{"skillUsage":{}}');run(['/learn curator run']);assert len(ls())==7,ls()
open(C+'/.claude.json','w').write(good)
o=run(['/learn curator dry-run','/learn curator run','/learn curator run']);print(ls());assert 'old-unused' not in ls() and len(ls())==6
i=o[1].split('rollback ')[1].split()[0]
run(['/learn rollback '+i]);assert open(C+'/skills/old-unused/references/r.md').read()=='ref' and len(ls())==7;print('CURATOR OK')
