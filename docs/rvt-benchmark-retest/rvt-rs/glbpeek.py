import json,struct,sys
raw=open(sys.argv[1],'rb').read()
n,t=struct.unpack_from('<II',raw,12)
doc=json.loads(raw[20:20+n])
print({k:(len(v) if isinstance(v,list) else v) for k,v in doc.items()})
nodes=doc['nodes']
for nd in nodes[:6]: print(json.dumps(nd)[:300])
withmesh=[x for x in nodes if 'mesh' in x]
print('mesh nodes',len(withmesh)); print(json.dumps(withmesh[0])[:400])
