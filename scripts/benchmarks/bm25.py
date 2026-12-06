"""Small deterministic BM25 used to build fixed candidate lists for offline benchmarks.

It stands in for a search provider's first-stage ranking so the MCP's own
reordering (mergeEvidence) and passage selection can be scored on public
relevance labels. It is not a model of any provider. Lucene-style IDF,
k1=0.9 and b=0.4 (the Anserini settings used for BEIR baselines), Lucene's
English stop words and no stemming.
"""
import math, re

STOP = frozenset("a an and are as at be but by for if in into is it no not of on or such that the their then there these they this to was will with".split())
TOKEN = re.compile(r"[^\W_]+")
K1, B = 0.9, 0.4


def tokenize(text):
    return [t for t in TOKEN.findall(str(text).lower()) if t not in STOP]


class BM25:
    """Index only the terms the queries use: memory stays small even for FiQA (57k documents)."""

    def __init__(self, docs, query_texts):
        # docs: iterable of (doc_id, text)
        vocab = {t for q in query_texts for t in tokenize(q)}
        self.ids, lengths, postings = [], [], {t: [] for t in vocab}
        for doc_id, text in docs:
            tokens = tokenize(text)
            index = len(self.ids)
            self.ids.append(doc_id)
            lengths.append(len(tokens))
            counts = {}
            for t in tokens:
                if t in postings:
                    counts[t] = counts.get(t, 0) + 1
            for t, c in counts.items():
                postings[t].append((index, c))
        self.lengths = lengths
        self.n = len(lengths)
        self.avg = sum(lengths) / self.n if self.n else 0.0
        self.postings = postings

    def idf(self, term):
        df = len(self.postings.get(term, ()))
        return math.log(1 + (self.n - df + 0.5) / (df + 0.5))

    def top(self, query, k, exclude=()):
        """[(doc_id, score)] best first; ties broken by doc id so the order is reproducible."""
        terms = {}
        for t in tokenize(query):
            terms[t] = terms.get(t, 0) + 1
        scores = {}
        for term, qtf in terms.items():
            idf = self.idf(term)
            for index, tf in self.postings.get(term, ()):
                norm = tf * (K1 + 1) / (tf + K1 * (1 - B + B * self.lengths[index] / self.avg))
                scores[index] = scores.get(index, 0.0) + qtf * idf * norm
        skip = set(exclude)
        ranked = sorted(((round(s, 9), self.ids[i]) for i, s in scores.items() if s > 0 and self.ids[i] not in skip), key=lambda x: (-x[0], str(x[1])))
        return [(doc_id, score) for score, doc_id in ranked[:k]]
