import collections,csv,hashlib,json,math,re,zipfile,pathlib
p=pathlib.Path(__file__).parent
archive=p/'trec-covid.zip'
assert hashlib.md5(archive.read_bytes()).hexdigest()=='ce62140cb23feb9becf6270d0d1fe6d1'
with zipfile.ZipFile(archive) as z:
 qrels=collections.defaultdict(dict); undefined=0
 with z.open('trec-covid/qrels/test.tsv') as f:
  import io
  for r in csv.DictReader(io.TextIOWrapper(f,encoding='utf-8'),delimiter='\t'):
   q,d,g=r['query-id'],r['corpus-id'],int(r['score'])
   if g == -1:
    undefined+=1;continue
   assert 0<=g<=2 and d not in qrels[q]
   qrels[q][d]=g
 queries={str(r['_id']):r['text'] for r in map(json.loads,z.open('trec-covid/queries.jsonl'))}
 assert len(queries)==50 and set(queries)==set(qrels)
 wanted=set().union(*(set(v) for v in qrels.values()))
 corpus={}
 token=re.compile(r'[^\W_]+',re.UNICODE)
 def terms(s):return token.findall(s.lower())
 df=collections.Counter();total_len=0
 for raw in z.open('trec-covid/corpus.jsonl'):
  r=json.loads(raw);i=r['_id']
  if i not in wanted:continue
  title=(r.get('title') or '')[:1500]
  text=(r.get('text') or '')[:max(0,1500-len(title)-1)]
  doc=(title+'\n'+text)[:1500]
  tf=collections.Counter(terms(doc))
  corpus[i]=(title,text,tf,sum(tf.values()))
  total_len+=sum(tf.values());df.update(tf.keys())
 n=len(corpus);avg=total_len/n
 rows=[];missing=0;all_negative=[]
 for q,query in sorted(queries.items(),key=lambda x:int(x[0])):
  qterms=collections.Counter(terms(query))
  def score(i):
   _,_,tf,dl=corpus[i]
   return sum(qn*math.log(1+(n-df[t]+.5)/(df[t]+.5))*tf[t]*2.2/(tf[t]+1.2*(.25+.75*dl/avg)) for t,qn in qterms.items() if tf[t])
  ids=sorted((i for i in qrels[q] if i in corpus),key=lambda i:(-score(i),i))[:16]
  missing+=sum(i not in corpus for i in qrels[q])
  assert len(ids)==16
  docs=[dict(id=i,title=corpus[i][0],text=corpus[i][1],grade=qrels[q][i]) for i in ids]
  if not any(d['grade']>0 for d in docs):all_negative.append(q)
  rows.append(dict(id=q,query=query,documents=docs))
 data=dict(schema=1,benchmark='trec-covid-single-use',archive_sha256=hashlib.sha256(archive.read_bytes()).hexdigest(),queries=rows,metadata=dict(topics=len(rows),judged_documents=len(wanted),available_judged_documents=n,missing_judgment_pairs=missing,undefined_grade_pairs=undefined,all_negative_topics=all_negative,global_avg_document_length=avg))
 sample=p/'sample.json'
 with sample.open('x') as f:json.dump(data,f,ensure_ascii=False,separators=(',',':'))
 masked=p/'masked';masked.mkdir(exist_ok=False)
 for q in rows:
  with (masked/(q['id']+'.json')).open('x') as f:json.dump(dict(id=q['id'],query=q['query'],documents=[(d['title']+'\n'+d['text'])[:1500] for d in q['documents']]),f,ensure_ascii=False,separators=(',',':'))
 print(json.dumps(data['metadata']))
 print('Sample SHA256',hashlib.sha256(sample.read_bytes()).hexdigest())
