import { describe, it, expect } from 'vitest';
import { IsolatedRunner } from '../src/services/execution/isolatedRunner.js';
import { getRoundTemplates } from '../src/utils/questionPack.js';
import { OptimizationEvaluatorService } from '../src/services/optimizationEvaluator.service.js';

/**
 * Guards the contest questions themselves:
 *  - nobody can score full marks (or close to it) by submitting the starter code
 *  - a correct solution, written separately from the answer generator, passes everything
 */
const SOLUTIONS: Record<string, Record<string, string>> = {
  'QuickSelect': { python: `d=list(map(int,open(0).read().split()))\nprint(sorted(d[1:])[-d[0]])` },
  'Two Sum II': {
    python: `d=list(map(int,open(0).read().split()))
t,a=d[0],d[1:]
for i in range(len(a)):
    for j in range(i+1,len(a)):
        if a[i]+a[j]==t: print(i+1,j+1); raise SystemExit`,
  },
  'Valid Parentheses': {
    python: `s=open(0).read().strip()
while True:
    n=s.replace('()','').replace('[]','').replace('{}','')
    if n==s: break
    s=n
print('true' if not s else 'false')`,
  },
  'Level Order': {
    python: `from collections import deque
d=open(0).read().split();v=d[1:]
q=deque([0])
while q:
    row=list(q);q.clear();print(*[v[i] for i in row])
    for i in row:
        for c in (2*i+1,2*i+2):
            if c<len(v): q.append(c)`,
  },
  'Opt #1': {
    python: `import sys
from collections import Counter
d=list(map(int,sys.stdin.buffer.read().split()));t=d[1];f={};c=0
for x in d[2:]:
    c+=f.get(t-x,0);f[x]=f.get(x,0)+1
print(c)`,
    c: `#include <stdio.h>
#include <stdlib.h>
static int f[4000001];
int main(){int n;long long t,x,c=0;scanf("%d %lld",&n,&t);while(n--){scanf("%lld",&x);long long y=t-x+2000000;if(y>=0&&y<=4000000)c+=f[y];f[x+2000000]++;}printf("%lld\\n",c);}`,
    cpp: `#include <bits/stdc++.h>
using namespace std;int main(){int n;long long t;cin>>n>>t;unordered_map<long long,int>f;long long c=0,x;while(n--){cin>>x;auto i=f.find(t-x);if(i!=f.end())c+=i->second;f[x]++;}cout<<c;}`,
    java: `import java.util.*;import java.io.*;public class Main{public static void main(String[] z)throws Exception{StreamTokenizer s=new StreamTokenizer(new BufferedInputStream(System.in));s.nextToken();int n=(int)s.nval;s.nextToken();long t=(long)s.nval,c=0;HashMap<Long,Integer>f=new HashMap<>();while(n-->0){s.nextToken();long x=(long)s.nval;c+=f.getOrDefault(t-x,0);f.merge(x,1,Integer::sum);}System.out.println(c);}}`,
  },
  'Opt #2': {
    python: `import sys
d=list(map(int,sys.stdin.buffer.read().split()))[1:]
p=0;lo=0;b=None
for x in d:
    p+=x
    if b is None or p-lo>b: b=p-lo
    if p<lo: lo=p
print(b)`,
    cpp: `#include <iostream>
using namespace std;int main(){int n;cin>>n;long long x,c,b;cin>>x;c=b=x;while(--n){cin>>x;c=max(x,c+x);b=max(b,c);}cout<<b;}`,
    java: `import java.io.*;public class Main{public static void main(String[] z)throws Exception{StreamTokenizer s=new StreamTokenizer(new BufferedInputStream(System.in));s.nextToken();int n=(int)s.nval;long c=0,b=Long.MIN_VALUE;for(int i=0;i<n;i++){s.nextToken();long x=(long)s.nval;c=i==0?x:Math.max(x,c+x);b=Math.max(b,c);}System.out.println(b);}}`,
  },
  'Opt #3': {
    python: `import sys
from itertools import accumulate
d=list(map(int,sys.stdin.buffer.read().split()));n,q=d[:2]
p=[0]+list(accumulate(d[2:2+n]));r=d[2+n:]
print("\\n".join(str(p[r[i+1]+1]-p[r[i]]) for i in range(0,2*q,2)))`,
    c: `#include <stdio.h>
#include <stdlib.h>
int main(){int n,q;scanf("%d %d",&n,&q);long long*p=calloc(n+1,8);for(int i=0;i<n;i++){scanf("%lld",&p[i+1]);p[i+1]+=p[i];}while(q--){int l,r;scanf("%d %d",&l,&r);printf("%lld\\n",p[r+1]-p[l]);}}`,
  },
  'Grand Finale #1': {
    python: `import sys,heapq
L=sys.stdin.read().split('\\n');C=int(L[0].split()[0]);Q=int(L[0].split()[1])
v={};s={};h=[];o=[]
for i in range(1,Q+1):
    p=L[i].split();k=p[1]
    if p[0]=='GET':
        if k not in v: o.append('-1');continue
        o.append(v[k])
    else:
        if k not in v and len(v)>=C:
            while True:
                f,t,x=heapq.heappop(h)
                if s.get(x)==(f,t): break
            del v[x],s[x]
        v[k]=p[2]
    s[k]=(s.get(k,(0,0))[0]+1,i);heapq.heappush(h,(s[k][0],i,k))
print('\\n'.join(o))`,
  },
  'Grand Finale #2': {
    python: `import sys
from collections import deque
d=list(map(int,sys.stdin.read().split()));n,m,S,T=d[:4]
g=[{} for _ in range(n+1)]
for i in range(4,4+3*m,3):
    u,v,c=d[i:i+3];g[u][v]=g[u].get(v,0)+c;g[v].setdefault(u,0)
F=0
while True:
    L=[-1]*(n+1);L[S]=0;q=deque([S])
    while q:
        u=q.popleft()
        for v,c in g[u].items():
            if c>0 and L[v]<0: L[v]=L[u]+1;q.append(v)
    if L[T]<0: break
    it=[list(x) for x in g];st=[S]
    while st:
        u=st[-1]
        if u==T:
            f=min(g[a][b] for a,b in zip(st,st[1:]));F+=f
            for a,b in zip(st,st[1:]): g[a][b]-=f;g[b][a]+=f
            st=[S];continue
        while it[u] and not(g[u][it[u][-1]]>0 and L[it[u][-1]]==L[u]+1): it[u].pop()
        if it[u]: st.append(it[u][-1])
        else:
            st.pop()
            if st: it[st[-1]].pop()
print(F)`,
  },
  'Grand Finale #3': {
    python: `import sys
from itertools import accumulate
from bisect import bisect_right
d=list(map(int,sys.stdin.read().split()));n,k=d[:2];a=d[2:2+n];p=[0]+list(accumulate(a))
lo,hi=max(a),sum(a)
while lo<hi:
    m=(lo+hi)//2;i=0;g=0
    while i<n and g<=k: i=bisect_right(p,p[i]+m)-1;g+=1
    if i>=n and g<=k: hi=m
    else: lo=m+1
print(lo)`,
  },
};

async function grade(t: any, language: string, code: string) {
  const testCases = t.testCases.map((tc: any, i: number) => ({ id: String(i), ...tc }));
  const execution = await IsolatedRunner.executeCode(language, code, testCases, t.timeLimitMs || 2000, t.memoryLimitMb || 128);
  if (t.type !== 'OPTIMIZATION') return { execution, share: execution.score / execution.totalScore };
  const result = OptimizationEvaluatorService.evaluate({
    execution,
    testCases,
    inputSizes: new Map(testCases.map((tc: any) => [tc.id, tc.inputSize ?? null])),
    language,
    maxPoints: t.points,
    timeLimitMs: t.timeLimitMs,
    memoryLimitMb: t.memoryLimitMb,
    totalHintPenalty: 0,
    unlockedHintsCount: 0,
  });
  return { execution, share: result.finalScore / t.points };
}

describe.each([1, 2, 3])('Round %i question quality', (round) => {
  for (const t of getRoundTemplates(round)) {
    const starters: [string, string][] = t.starterCodes ? Object.entries(t.starterCodes) : [['python', t.initialCode]];
    const solution = Object.entries(SOLUTIONS).find(([key]) => t.title.includes(key))?.[1];

    for (const [language, code] of starters) {
      it(`${t.title} [${language}]: starter code is not already a solution`, async () => {
        const { execution, share } = await grade(t, language, code);
        console.info(`starter ${language} ${t.title}: ${Math.round(share * 100)}%`);
        expect(execution.passedTests).toBeLessThan(execution.totalTests);
        expect(share).toBeLessThanOrEqual(0.25);
      }, 60000);

      it(`${t.title} [${language}]: a correct solution earns full marks`, async () => {
        expect(solution?.[language], 'add a reference solution for this question').toBeTruthy();
        const { execution, share } = await grade(t, language, solution![language]);
        console.info(`solution ${language} ${t.title}: ${Math.round(share * 100)}% in ${execution.runtimeMs}ms, ${Math.round(execution.memoryKb / 1024)}MB`);
        expect(execution.testResults.filter((r) => !r.passed).map((r) => [r.testCaseId, r.status, r.errorMessage])).toEqual([]);
        expect(share).toBe(1);
      }, 60000);
    }
  }
});
