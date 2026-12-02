"""Fetch a reproducible public MIRACL reranking sample. Never store provider keys or publish passages in the repo."""
import argparse, collections, concurrent.futures, hashlib, json, pathlib, unicodedata, re, urllib.request
REV="ab6f54eff185a84bc1f6ab96b56bc7df87433228"
ORIG="5be20db9509754dadad47689368639fcec739c00"
HASHES={
"ar-corpus.parquet":"3025eff1adeca0d628814e024ee2b1ed16479728a89a91e31d55349ed4f96508",
"ar-queries.parquet":"d067f329a6797215776d7ddddf095328f7b115a873bb8d7ce5289b33172e500c",
"ar-top_ranked.parquet":"060121acee1ff101711d2f54376b25db38a730ec3b4779994d0bf2f9062d52a5",
"ar-qrels.parquet":"b9acf3e2c784c6782795b84c6e6db94403fce31d406b90c34c317650f01dfc4e",
"ar-topics.tsv":"10b534b889ec46e23df478eee09410ef2880d90d419644dfed5d05d39b57ece0",
"ar-qrels.tsv":"3670a7804dedd5a602dad0661f6adb1e65b197829d5571f428e0af7fc46aa313",
"en-corpus.parquet":"cf0679ffc34fd67a14c68554b446618c353e7f0a8c3cb6ce1c31b14f9b765416",
"en-queries.parquet":"79265c85080b101de7abd590cc6aecbafa14cf0001fa778f7c2eeac1928c7734",
"en-top_ranked.parquet":"f549fd8a3746546f37095083a9ce006f7348e09fab4da2b471b57703cf538c01",
"en-qrels.parquet":"925bacac253aa59680f308c2779367bc31e8189e569df5519880e623b489c7e4",
"en-topics.tsv":"25d9e6d17656674fd7aa3b67ee912c71545e664a842b147bfc17e9ff391db3da",
"en-qrels.tsv":"a0af836c300e85088c4d73449492e2378280f967cac032853c9e11f3bc8a8d81",
"fr-corpus.parquet":"b7d18a32a1feadd7d6488eae390f1dcaac312f74ba4b422eb6ed66a364752620",
"fr-queries.parquet":"1e679caf7385c1b69fa22fe125508765ee51b046ba33d0718e0a1ebe88f0678f",
"fr-top_ranked.parquet":"21a9e416c236c9e2e0507f3834927fe6229189eebcc21a56ee59d4ca105da97d",
"fr-qrels.parquet":"555491dc5997455c73cdc13de78c92bab3b90fd8b99ec26528565c10fd3384bd",
"fr-topics.tsv":"dd471f3a0a594d212b30495f8b1d9759451aea399b44e02de6ca9c5550930106",
"fr-qrels.tsv":"823e8f6fd297064d67efe37991cd3953414dc040c290f249b0895925f03509ad"}
def digest(p):
    with p.open("rb") as f: return hashlib.file_digest(f,"sha256").hexdigest()
def download(root,name):
    p=root/name
    lang,kind=name.split("-",1)
    if kind.endswith(".parquet"):
        url=f"https://huggingface.co/datasets/mteb/MIRACLReranking/resolve/{REV}/{lang}-{kind[:-8]}/dev-00000-of-00001.parquet"
    else:
        stem=kind[:-4]
        url=f"https://huggingface.co/datasets/miracl/miracl/resolve/{ORIG}/miracl-v1.0-{lang}/{stem}/{stem}.miracl-v1.0-{lang}-dev.tsv"
    if not p.exists():
        temp=p.with_suffix(p.suffix+".part")
        with urllib.request.urlopen(url,timeout=90) as response,temp.open("wb") as out:
            total=0
            while chunk:=response.read(1024*1024):
                total+=len(chunk)
                if total>200_000_000: raise ValueError("Dataset file exceeds expected size boundary")
                out.write(chunk)
        if digest(temp)!=HASHES[name]: raise ValueError(f"Digest mismatch: {name}")
        temp.replace(p)
    if digest(p)!=HASHES[name]: raise ValueError(f"Digest mismatch: {name}")
# Development uses ordered positions [0,70); holdout uses [70,140). A fresh split
# may only draw from positions >= RESERVED, so it is disjoint by construction.
PER_SPLIT=70
RESERVED=2*PER_SPLIT
def order_key(lang,qid):
    return hashlib.sha256(("search-mcp-miracl-v1:"+lang+":"+qid).encode()).digest()
def normalize_query(text):
    text=unicodedata.normalize("NFKC",text).lower()
    text="".join(" " if unicodedata.category(c)[0] in "PS" else c for c in text)
    return re.sub(r"\s+"," ",text).strip()
def fresh_select(eligible,lang,size):
    """Select a fresh split from rows beyond the reserved dev/holdout positions.
    Rows whose normalized query text also appears in a reserved row are dropped
    (duplicate MIRACL topics under different IDs would otherwise leak). Never wraps
    around, re-samples or tops up from reserved rows: an insufficient pool fails."""
    if not isinstance(size,int) or size<1: raise ValueError("Fresh split size must be a positive integer")
    ordered=sorted(eligible,key=lambda row:order_key(lang,row[0]))
    reserved=ordered[:RESERVED]
    if len(reserved)<RESERVED: raise ValueError(f"Reserved dev/holdout positions incomplete: {lang} {len(reserved)}")
    reserved_ids={r[0] for r in reserved}; reserved_text={normalize_query(r[1]) for r in reserved}
    candidates=ordered[RESERVED:]; seen=set(); chosen=[]; dropped=0
    for row in candidates:
        key=normalize_query(row[1])
        if row[0] in reserved_ids or key in reserved_text or key in seen: dropped+=1; continue
        seen.add(key); chosen.append(row)
        if len(chosen)==size: break
    if len(chosen)<size:
        raise ValueError(f"Insufficient fresh queries for {lang}: requested {size}, available {len(chosen)} after {RESERVED} reserved and {dropped} contaminated rows; refusing to reuse dev/holdout queries")
    return chosen,{"eligible":len(eligible),"reserved":RESERVED,"available_after_reserved":len(candidates),"dropped_contaminated":dropped,"selected":len(chosen)}
def sample(root,lang,offset=0,fresh=None):
    import pyarrow.parquet as pq
    queries=pq.read_table(root/f"{lang}-queries.parquet").to_pylist()
    ranked={r["query-id"]:r["corpus-ids"] for r in pq.read_table(root/f"{lang}-top_ranked.parquet").to_pylist()}
    labels=collections.defaultdict(dict)
    for r in pq.read_table(root/f"{lang}-qrels.parquet").to_pylist():
        labels[r["query-id"]][r["corpus-id"]]=int(r["score"])
    official_topics=collections.defaultdict(list)
    for line in (root/f"{lang}-topics.tsv").read_text(encoding="utf-8").splitlines():
        key,query=line.split("\t",1);official_topics[query.strip()].append(key)
    positive_counts=collections.Counter()
    for line in (root/f"{lang}-qrels.tsv").read_text(encoding="utf-8").splitlines():
        qid,_,_,score=line.split()
        if int(score)>0:positive_counts[qid]+=1
    eligible=[]
    for q in queries:
        qid=q["_id"]; text=q["text"].strip(); ids=ranked[qid][:16]; grades=labels[qid]
        orig=official_topics.get(text,[])
        # Original topic and positive count check. MTEB passage IDs were remapped,
        # so document-by-document original qrel reconciliation is not possible.
        if not orig or not any(0<sum(v>0 for v in grades.values())<=positive_counts[x] for x in orig):continue
        if len(ids)!=16 or not any(grades.get(d,0)>0 for d in ids):continue
        if any(d not in grades for d in ids):continue
        eligible.append((qid,text,ids,grades))
    eligible.sort(key=lambda row:order_key(lang,row[0]))
    if fresh is None:
        chosen=eligible[offset:offset+70]
        if len(chosen)!=70:raise ValueError(f"Insufficient eligible queries: {lang} {len(eligible)}")
        audit=None
    else:
        chosen,audit=fresh_select(eligible,lang,fresh)
    needed={d for _,_,ids,_ in chosen for d in ids}; passages={}
    for batch in pq.ParquetFile(root/f"{lang}-corpus.parquet").iter_batches(batch_size=4096):
        for row in batch.to_pylist():
            if row["_id"] in needed:passages[row["_id"]]=row["text"]
    assert len(passages)==len(needed)
    rows=[{"id":lang+":"+qid,"language":lang,"query":text,"documents":[{"id":d,"text":passages[d][:1500],"grade":grades[d]} for d in ids]} for qid,text,ids,grades in chosen]
    return (rows,len(eligible)) if fresh is None else (rows,audit)
def main():
    ap=argparse.ArgumentParser();ap.add_argument("--cache",required=True);ap.add_argument("--output",required=True);ap.add_argument("--holdout",action="store_true")
    ap.add_argument("--fresh",help="Comma-separated languages for a fresh split disjoint from dev and holdout, e.g. fr")
    ap.add_argument("--fresh-size",type=int,help="Queries per language for --fresh (required; no default so a small pool is never silently accepted)")
    args=ap.parse_args()
    if args.fresh is not None:
        if args.holdout: raise SystemExit("--fresh and --holdout are mutually exclusive")
        langs=[x.strip() for x in args.fresh.split(",") if x.strip()]
        if not langs or any(l not in ("ar","en","fr") for l in langs) or len(set(langs))!=len(langs): raise SystemExit("--fresh accepts a unique subset of ar,en,fr")
        if args.fresh_size is None: raise SystemExit("--fresh requires --fresh-size")
        return main_fresh(args,langs)
    elif args.fresh_size is not None: raise SystemExit("--fresh-size requires --fresh")
    root=pathlib.Path(args.cache);root.mkdir(parents=True,exist_ok=True)
    with concurrent.futures.ThreadPoolExecutor(max_workers=4) as ex:list(ex.map(lambda n:download(root,n),HASHES))
    rows=[];coverage={}
    for lang in ("ar","en","fr"):
        q,n=sample(root,lang,70 if args.holdout else 0);rows+=q;coverage[lang]=n
    out={"dataset":"mteb/MIRACLReranking","dataset_revision":REV,"original_revision":ORIG,"license":"CC-BY-SA-4.0 (MTEB dataset)","sample_method":"70 per language, deterministic SHA-256 order among dev queries with a positive in first 16 candidates and original topic/positive-count check"+("; offset 70 for disjoint holdout" if args.holdout else ""),"limitations":["Reranking of fixed candidates, not live web-search recall.","Published MTEB zero labels can include unjudged candidates.","Remapped IDs prevent exact document-by-document original qrel verification.","Passages clipped to current MCP reranking input size."],"eligible":coverage,"queries":rows}
    pathlib.Path(args.output).write_text(json.dumps(out,ensure_ascii=False,separators=(",",":")),encoding="utf-8",newline="\n")
    print(json.dumps({"queries":len(rows),"eligible":coverage,"sample_sha256":digest(pathlib.Path(args.output))}))
def main_fresh(args,langs):
    root=pathlib.Path(args.cache);root.mkdir(parents=True,exist_ok=True)
    names=[n for n in HASHES if n.split("-",1)[0] in langs]
    with concurrent.futures.ThreadPoolExecutor(max_workers=4) as ex:list(ex.map(lambda n:download(root,n),names))
    rows=[];audit={}
    for lang in langs:
        q,a=sample(root,lang,fresh=args.fresh_size);rows+=q;audit[lang]=a
    out={"dataset":"mteb/MIRACLReranking","dataset_revision":REV,"original_revision":ORIG,"license":"CC-BY-SA-4.0 (MTEB dataset)","split":"fresh","per_language":args.fresh_size,"languages":langs,"reserved_positions":RESERVED,"sample_method":f"{args.fresh_size} per language from deterministic SHA-256 order positions >= {RESERVED} (after dev [0,70) and holdout [70,140)); rows sharing normalized query text with a reserved row are dropped","limitations":["Reranking of fixed candidates, not live web-search recall.","Published MTEB zero labels can include unjudged candidates.","Remapped IDs prevent exact document-by-document original qrel verification.","Passages clipped to current MCP reranking input size.","A fresh split must not be used for tuning; use it once, then retire or extend it."],"audit":audit,"queries":rows}
    pathlib.Path(args.output).write_text(json.dumps(out,ensure_ascii=False,separators=(",",":")),encoding="utf-8",newline="\n")
    print(json.dumps({"queries":len(rows),"audit":audit,"sample_sha256":digest(pathlib.Path(args.output))}))
if __name__=="__main__":main()
