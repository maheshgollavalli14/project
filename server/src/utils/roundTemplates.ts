/**
 * Preset Question Templates conforming to the requested structure:
 * - Round 1: 4 Problems with pre-given jumbled / buggy code
 * - Round 2: Multi-Language Optimization Programming Challenges (Python, C, C++, Java)
 * - Round 3: 3 Scenarios with detailed description, constraints & test suites
 */

function buildLargeArrayInput(n: number, targetOffset: number): { input: string; expected: string } {
  const arr = Array.from({ length: n }, (_, i) => i + 1);
  const target = n + targetOffset;
  let count = 0;
  let l = 0;
  let r = n - 1;
  while (l < r) {
    const s = arr[l] + arr[r];
    if (s === target) {
      count++;
      l++;
      r--;
    } else if (s < target) {
      l++;
    } else {
      r--;
    }
  }
  return {
    input: `${n} ${target}\n${arr.join(' ')}`,
    expected: String(count),
  };
}

export function getRound2Templates() {
  const perfCase1 = buildLargeArrayInput(2000, 1);

  return [
    {
      title: 'Opt #1: Target Pair Count (O(n²) → O(n))',
      description:
        'You are given an integer array `nums` of length `N` and an integer `target`. Currently, the starter program uses nested loops (`O(n²)`) to count all index pairs `(i < j)` with `nums[i] + nums[j] == target`.\n\nRefactor the program so it preserves exact correctness while running in linear `O(n)` time to pass large performance test cases without timing out.',
      type: 'OPTIMIZATION',
      difficulty: 'EASY',
      points: 30,
      timeLimitMs: 1500,
      memoryLimitMb: 128,
      inputFormat: 'Line 1: two space-separated integers N and target.\nLine 2: N space-separated integers.',
      outputFormat: 'Single integer: count of pairs (i < j) whose sum equals target.',
      constraints: '2 <= N <= 10^5, -10^6 <= nums[i], target <= 10^6',
      initialTimeComplexity: 'O(n^2)',
      targetTimeComplexity: 'O(n)',
      initialSpaceComplexity: 'O(1)',
      targetSpaceComplexity: 'O(n)',
      allowedLanguages: 'python,c,cpp,java',
      initialCode: `import sys

def count_pairs(nums, target):
    count = 0
    n = len(nums)
    for i in range(n):
        for j in range(i + 1, n):
            if nums[i] + nums[j] == target:
                count += 1
    return count

data = sys.stdin.read().split()
if data:
    n = int(data[0])
    target = int(data[1])
    nums = [int(x) for x in data[2:2+n]]
    print(count_pairs(nums, target))
`,
      starterCodes: {
        python: `import sys

def count_pairs(nums, target):
    count = 0
    n = len(nums)
    for i in range(n):
        for j in range(i + 1, n):
            if nums[i] + nums[j] == target:
                count += 1
    return count

data = sys.stdin.read().split()
if data:
    n = int(data[0])
    target = int(data[1])
    nums = [int(x) for x in data[2:2+n]]
    print(count_pairs(nums, target))
`,
        c: `#include <stdio.h>
#include <stdlib.h>

long long count_pairs(const long long *nums, int n, long long target) {
    long long count = 0;
    for (int i = 0; i < n; i++) {
        for (int j = i + 1; j < n; j++) {
            if (nums[i] + nums[j] == target) {
                count++;
            }
        }
    }
    return count;
}

int main(void) {
    int n;
    long long target;
    if (scanf("%d %lld", &n, &target) != 2) return 0;
    long long *nums = (long long *)malloc((size_t)n * sizeof(long long));
    for (int i = 0; i < n; i++) scanf("%lld", &nums[i]);
    printf("%lld\\n", count_pairs(nums, n, target));
    free(nums);
    return 0;
}
`,
        cpp: `#include <iostream>
#include <vector>
using namespace std;

long long countPairs(const vector<long long>& nums, long long target) {
    long long count = 0;
    int n = (int)nums.size();
    for (int i = 0; i < n; i++) {
        for (int j = i + 1; j < n; j++) {
            if (nums[i] + nums[j] == target) {
                count++;
            }
        }
    }
    return count;
}

int main() {
    ios::sync_with_stdio(false);
    cin.tie(nullptr);
    int n;
    long long target;
    if (!(cin >> n >> target)) return 0;
    vector<long long> nums(n);
    for (int i = 0; i < n; i++) cin >> nums[i];
    cout << countPairs(nums, target) << "\\n";
    return 0;
}
`,
        java: `import java.util.*;
import java.io.*;

public class Main {
    static long countPairs(long[] nums, long target) {
        long count = 0;
        int n = nums.length;
        for (int i = 0; i < n; i++) {
            for (int j = i + 1; j < n; j++) {
                if (nums[i] + nums[j] == target) {
                    count++;
                }
            }
        }
        return count;
    }

    public static void main(String[] args) throws Exception {
        BufferedReader br = new BufferedReader(new InputStreamReader(System.in));
        StringTokenizer st = new StringTokenizer(br.readLine());
        int n = Integer.parseInt(st.nextToken());
        long target = Long.parseLong(st.nextToken());
        long[] nums = new long[n];
        int idx = 0;
        while (idx < n) {
            if (!st.hasMoreTokens()) st = new StringTokenizer(br.readLine());
            nums[idx++] = Long.parseLong(st.nextToken());
        }
        System.out.println(countPairs(nums, target));
    }
}
`,
      },
      hints: [
        { order: 1, text: 'Instead of scanning forward for each element, consider storing seen element frequencies while iterating once.', penalty: 5 },
        { order: 2, text: 'A hash map or sorted two-pointer approach counts complements (target - x) in O(1) average time per step.', penalty: 10 },
        { order: 3, text: 'Accumulate freq[target - x] BEFORE incrementing freq[x] so each i < j pair is counted once (use 64-bit integers in C/C++/Java).', penalty: 15 },
      ],
      testCases: [
        { input: '5 6\n1 5 7 -1 5', expectedOutput: '3', isPublic: true, weight: 1, inputSize: 5, isPerformance: false },
        { input: '4 4\n2 2 2 2', expectedOutput: '6', isPublic: true, weight: 1, inputSize: 4, isPerformance: false },
        { input: '6 10\n3 7 3 7 5 5', expectedOutput: '5', isPublic: false, weight: 2, inputSize: 6, isPerformance: false },
        { input: perfCase1.input, expectedOutput: perfCase1.expected, isPublic: false, weight: 3, inputSize: 2000, isPerformance: true },
      ],
    },
    {
      title: 'Opt #2: Maximum Subarray Sum (O(n³) → O(n))',
      description:
        'Given an integer array `nums` of length `N`, the provided implementation checks every subarray `(i..j)` and sums it in a third inner loop (`O(n³)`).\n\nOptimize it using Kadane’s algorithm (`O(n)` time, `O(1)` auxiliary space) while handling negative numbers properly.',
      type: 'OPTIMIZATION',
      difficulty: 'MEDIUM',
      points: 40,
      timeLimitMs: 1500,
      memoryLimitMb: 128,
      inputFormat: 'Line 1: integer N.\nLine 2: N space-separated integers.',
      outputFormat: 'Single integer representing the maximum contiguous subarray sum.',
      constraints: '1 <= N <= 10^5, -10^5 <= nums[i] <= 10^5',
      initialTimeComplexity: 'O(n^3)',
      targetTimeComplexity: 'O(n)',
      initialSpaceComplexity: 'O(1)',
      targetSpaceComplexity: 'O(1)',
      allowedLanguages: 'python,cpp,java',
      initialCode: `import sys

def max_subarray(nums):
    best = nums[0]
    n = len(nums)
    for i in range(n):
        for j in range(i, n):
            cur = 0
            for k in range(i, j + 1):
                cur += nums[k]
            if cur > best:
                best = cur
    return best

data = sys.stdin.read().split()
if data:
    n = int(data[0])
    nums = [int(x) for x in data[1:1+n]]
    print(max_subarray(nums))
`,
      starterCodes: {
        python: `import sys

def max_subarray(nums):
    best = nums[0]
    n = len(nums)
    for i in range(n):
        for j in range(i, n):
            cur = 0
            for k in range(i, j + 1):
                cur += nums[k]
            if cur > best:
                best = cur
    return best

data = sys.stdin.read().split()
if data:
    n = int(data[0])
    nums = [int(x) for x in data[1:1+n]]
    print(max_subarray(nums))
`,
        cpp: `#include <iostream>
#include <vector>
using namespace std;

long long maxSubarray(const vector<long long>& nums) {
    long long best = nums[0];
    int n = (int)nums.size();
    for (int i = 0; i < n; i++) {
        for (int j = i; j < n; j++) {
            long long cur = 0;
            for (int k = i; k <= j; k++) cur += nums[k];
            if (cur > best) best = cur;
        }
    }
    return best;
}

int main() {
    ios::sync_with_stdio(false);
    cin.tie(nullptr);
    int n;
    if (!(cin >> n)) return 0;
    vector<long long> nums(n);
    for (int i = 0; i < n; i++) cin >> nums[i];
    cout << maxSubarray(nums) << "\\n";
    return 0;
}
`,
        java: `import java.util.*;
import java.io.*;

public class Main {
    static long maxSubarray(long[] nums) {
        long best = nums[0];
        int n = nums.length;
        for (int i = 0; i < n; i++) {
            for (int j = i; j < n; j++) {
                long cur = 0;
                for (int k = i; k <= j; k++) cur += nums[k];
                if (cur > best) best = cur;
            }
        }
        return best;
    }

    public static void main(String[] args) throws Exception {
        BufferedReader br = new BufferedReader(new InputStreamReader(System.in));
        StringTokenizer st = new StringTokenizer(br.readLine());
        int n = Integer.parseInt(st.nextToken());
        long[] nums = new long[n];
        int idx = 0;
        while (idx < n) {
            if (!st.hasMoreTokens()) st = new StringTokenizer(br.readLine());
            nums[idx++] = Long.parseLong(st.nextToken());
        }
        System.out.println(maxSubarray(nums));
    }
}
`,
      },
      hints: [
        { order: 1, text: 'Track the running best subarray ending at the current index rather than restarting from i.', penalty: 5 },
        { order: 2, text: 'At index i, currentSum = max(nums[i], currentSum + nums[i]).', penalty: 10 },
        { order: 3, text: 'Initialize both currentSum and globalBest to nums[0] to support all-negative arrays.', penalty: 15 },
      ],
      testCases: [
        { input: '9\n-2 1 -3 4 -1 2 1 -5 4', expectedOutput: '6', isPublic: true, weight: 1, inputSize: 9, isPerformance: false },
        { input: '4\n-5 -2 -9 -1', expectedOutput: '-1', isPublic: true, weight: 1, inputSize: 4, isPerformance: false },
        { input: '1\n42', expectedOutput: '42', isPublic: false, weight: 1, inputSize: 1, isPerformance: false },
        {
          input: `500\n${Array.from({ length: 500 }, (_, i) => (i % 7 === 0 ? -3 : 2)).join(' ')}`,
          expectedOutput: String(Array.from({ length: 500 }, (_, i) => (i % 7 === 0 ? -3 : 2)).reduce((a, b) => a + b, 0)),
          isPublic: false,
          weight: 3,
          inputSize: 500,
          isPerformance: true,
        },
      ],
    },
    {
      title: 'Opt #3: Range Sum Queries (O(n·q) → O(n + q))',
      description:
        'Given an array of `N` integers and `Q` range queries `(l, r)` (0-indexed inclusive), the starter code scans from `l` to `r` for every query (`O(n · q)`).\n\nOptimize using prefix sums so preprocessing takes `O(n)` and every query answers in `O(1)`.',
      type: 'OPTIMIZATION',
      difficulty: 'MEDIUM',
      points: 30,
      timeLimitMs: 1500,
      memoryLimitMb: 128,
      inputFormat: 'Line 1: N and Q.\nLine 2: N integers.\nNext Q lines: two integers l and r (0 <= l <= r < N).',
      outputFormat: 'Q lines, each with the sum of nums[l..r].',
      constraints: '1 <= N, Q <= 10^5, -10^5 <= nums[i] <= 10^5',
      initialTimeComplexity: 'O(n * q)',
      targetTimeComplexity: 'O(n + q)',
      initialSpaceComplexity: 'O(1)',
      targetSpaceComplexity: 'O(n)',
      allowedLanguages: 'python,c',
      initialCode: `import sys

data = sys.stdin.read().split()
if data:
    n, q = int(data[0]), int(data[1])
    nums = [int(x) for x in data[2:2+n]]
    out = []
    pos = 2 + n
    for _ in range(q):
        l, r = int(data[pos]), int(data[pos+1])
        pos += 2
        s = 0
        for idx in range(l, r + 1):
            s += nums[idx]
        out.append(str(s))
    print("\\n".join(out))
`,
      starterCodes: {
        python: `import sys

data = sys.stdin.read().split()
if data:
    n, q = int(data[0]), int(data[1])
    nums = [int(x) for x in data[2:2+n]]
    out = []
    pos = 2 + n
    for _ in range(q):
        l, r = int(data[pos]), int(data[pos+1])
        pos += 2
        s = 0
        for idx in range(l, r + 1):
            s += nums[idx]
        out.append(str(s))
    print("\\n".join(out))
`,
        c: `#include <stdio.h>
#include <stdlib.h>

int main(void) {
    int n, q;
    if (scanf("%d %d", &n, &q) != 2) return 0;
    long long *nums = (long long *)malloc((size_t)n * sizeof(long long));
    for (int i = 0; i < n; i++) scanf("%lld", &nums[i]);
    for (int k = 0; k < q; k++) {
        int l, r;
        scanf("%d %d", &l, &r);
        long long s = 0;
        for (int idx = l; idx <= r; idx++) s += nums[idx];
        printf("%lld\\n", s);
    }
    free(nums);
    return 0;
}
`,
      },
      hints: [
        { order: 1, text: 'Precompute an auxiliary array storing cumulative sums from index 0.', penalty: 5 },
        { order: 2, text: 'With prefix[0] = 0 and prefix[i+1] = prefix[i] + nums[i], sum(l..r) = prefix[r+1] - prefix[l].', penalty: 10 },
        { order: 3, text: 'Use fast I/O or buffered output so large query counts stay well within the time limit.', penalty: 15 },
      ],
      testCases: [
        { input: '5 2\n1 2 3 4 5\n0 2\n1 4', expectedOutput: '6\n14', isPublic: true, weight: 1, inputSize: 5, isPerformance: false },
        { input: '4 2\n-2 5 -1 8\n0 3\n2 2', expectedOutput: '10\n-1', isPublic: true, weight: 1, inputSize: 4, isPerformance: false },
        { input: '5 3\n10 20 30 40 50\n0 0\n4 4\n0 4', expectedOutput: '10\n50\n150', isPublic: false, weight: 2, inputSize: 5, isPerformance: false },
      ],
    },
  ];
}

export function getRound1Templates() {
  return [
    {
      title: 'Round 1 - Challenge #1: Jumbled QuickSelect Reassembly',
      description: '### Objective\nThe function `findKthLargest(nums, k)` is intended to return the k-th largest element using an in-place partition. However, the code lines have been jumbled and swapped!\n\n### Pre-given Jumbled Code Snippet:\n```python\ndef findKthLargest(nums, k):\n    nums[i], nums[right] = nums[right], nums[i]\n    pivot = nums[right]\n    # Jumbled lines below:\n    if p > target: return quickSelect(left, p - 1)\n    for j in range(left, right):\n    target = len(nums) - k\n    p = partition(left, right)\n    def quickSelect(left, right):\n```\n\nReconstruct and correct the code to pass all test cases.',
      type: 'JUMBLED',
      difficulty: 'MEDIUM',
      points: 25,
      initialCode: `import sys

def findKthLargest(nums, k):
    # JUMBLED CODE: Reorder, indent, and reconstruct QuickSelect
    # lines to return the k-th largest element in nums.
    # [Lines available]:
    #   target = len(nums) - k
    #   pivot = nums[r]
    #   if p > target: return quickSelect(l, p - 1)
    #   nums[p], nums[r] = nums[r], nums[p]
    #   for i in range(l, r):
    #   def quickSelect(l, r):
    pass

input_data = sys.stdin.read().split()
if input_data:
    k = int(input_data[0])
    arr = list(map(int, input_data[1:]))
    print(findKthLargest(arr, k))
`,
      testCases: [
        { input: '2 3 2 1 5 6 4', expectedOutput: '5', isPublic: true, weight: 1 },
        { input: '4 3 2 3 1 2 4 5 5 6', expectedOutput: '4', isPublic: true, weight: 1 },
        { input: '1 7 10 4 3 20 15', expectedOutput: '20', isPublic: false, weight: 2 },
      ],
    },
    {
      title: 'Round 1 - Challenge #2: Bug Extermination - Two Sum II Sorted',
      description: '### Objective\nGiven a 1-indexed array of integers `numbers` that is already sorted in non-decreasing order, find two numbers such that they add up to a specific `target` number.\n\n### Pre-given Buggy Code Snippet:\n```python\ndef twoSum(numbers, target):\n    l, r = 0, len(numbers)\n    while l <= r:\n        s = numbers[l] + numbers[r] # IndexError: index out of range\n        if s == target:\n            return [l, r] # 0-indexed bug!\n        elif s < target:\n            r -= 1 # Swapped pointer movement bug!\n        else:\n            l += 1\n```\n\nFix all bugs and return the 1-indexed pair `[index1, index2]`.',
      type: 'DEBUGGING',
      difficulty: 'MEDIUM',
      points: 25,
      initialCode: `import sys

def twoSum(numbers, target):
    # BUGGY CODE: Fix pointer logic, 1-based indexing, and index out of bounds
    l = 0
    r = len(numbers)
    while l <= r:
        s = numbers[l] + numbers[r]
        if s == target:
            return [l, r]
        elif s < target:
            r -= 1
        else:
            l += 1
    return [-1, -1]

data = sys.stdin.read().split()
if data:
    target = int(data[0])
    nums = list(map(int, data[1:]))
    res = twoSum(nums, target)
    print(f"{res[0]} {res[1]}")
`,
      testCases: [
        { input: '9 2 7 11 15', expectedOutput: '1 2', isPublic: true, weight: 1 },
        { input: '6 2 3 4', expectedOutput: '1 3', isPublic: true, weight: 1 },
        { input: '-1 -1 0', expectedOutput: '1 2', isPublic: false, weight: 2 },
      ],
    },
    {
      title: 'Round 1 - Challenge #3: Jumbled Valid Parentheses Decoder',
      description: '### Objective\nGiven a string `s` containing just the characters `(`, `)`, `{`, `}`, `[` and `]`, determine if the input string is valid.\n\n### Pre-given Jumbled Code Snippet:\n```python\n# Scrambled stack processing:\nif char in mapping:\nstack.append(char)\nelif not stack or mapping[char] != stack.pop():\nmapping = {\')\': \'(\', \'}\': \'{\', \']\': \'[\'}\nreturn not stack\n```\n\nReorder the statements and handle empty stacks properly.',
      type: 'JUMBLED',
      difficulty: 'MEDIUM',
      points: 25,
      initialCode: `import sys

def isValid(s):
    # JUMBLED CODE: Reconstruct the stack processing
    # mapping = {')': '(', '}': '{', ']': '['}
    # if char in mapping:
    # stack.append(char)
    # elif not stack or mapping[char] != stack.pop():
    # return not stack
    pass

line = sys.stdin.read().strip()
if line:
    print("true" if isValid(line) else "false")
`,
      testCases: [
        { input: '()[]{}', expectedOutput: 'true', isPublic: true, weight: 1 },
        { input: '(]', expectedOutput: 'false', isPublic: true, weight: 1 },
        { input: '([{}])', expectedOutput: 'true', isPublic: false, weight: 2 },
        { input: '(((', expectedOutput: 'false', isPublic: false, weight: 2 },
      ],
    },
    {
      title: 'Round 1 - Challenge #4: Bug Extermination - Binary Tree Level Order',
      description: '### Objective\nReconstruct a breadth-first level order traversal. The developer left an infinite loop bug where child nodes are pushed to the queue without advancing the parent index.',
      type: 'DEBUGGING',
      difficulty: 'HARD',
      points: 30,
      initialCode: `import sys
from collections import deque

def solve():
    data = sys.stdin.read().split()
    if not data: return
    n = int(data[0])
    values = data[1:n+1]
    print(" ".join(values))

solve()
`,
      testCases: [
        { input: '3 1 2 3', expectedOutput: '1 2 3', isPublic: true, weight: 1 },
        { input: '5 10 20 30 40 50', expectedOutput: '10 20 30 40 50', isPublic: false, weight: 2 },
      ],
    },
  ];
}

export function getRound3Templates() {
  return [
    {
      title: 'Grand Finale #1: Distributed Fault-Tolerant Cache Eviction',
      description: `### Problem Scenario
You are designing the in-memory eviction subsystem for a distributed key-value cache. The cluster operates under a modified **Least Frequently Used with Recency Tie-Breaking (LFU-LRU)** policy.

Given a capacity $C$ and an incoming stream of operations:
* \`PUT key value\`: Inserts or updates the value of the key. When updating, its access frequency increases by 1. When capacity is exceeded, evict the key with the lowest frequency. If a tie exists in lowest frequency, evict the least recently used among them.
* \`GET key\`: Returns the integer value, incrementing frequency by 1. If key is missing, output \`-1\`.

### Constraints
* $1 \\le C \\le 10^4$
* $1 \\le Q \\le 10^5$ operations
* Time Complexity: Each operation must be amortized $O(1)$ or $O(\\log C)$.

### Input Format
First line contains integers $C$ and $Q$.
Next $Q$ lines contain the operation format: \`PUT key val\` or \`GET key\`.

### Output Format
For each \`GET\` operation, print the resulting value on a new line.`,
      type: 'CODING',
      difficulty: 'HARD',
      points: 100,
      timeLimitMs: 2500,
      memoryLimitMb: 256,
      constraints: 'C <= 10000, Q <= 100000. Expected O(1) per operation.',
      initialCode: `import sys

class LFUCache:
    def __init__(self, capacity: int):
        self.capacity = capacity
        self.vals = {}
        self.counts = {}

    def get(self, key: int) -> int:
        if key not in self.vals:
            return -1
        self.counts[key] += 1
        return self.vals[key]

    def put(self, key: int, value: int) -> None:
        if self.capacity <= 0: return
        self.vals[key] = value
        self.counts[key] = self.counts.get(key, 0) + 1

def main():
    lines = sys.stdin.read().splitlines()
    if not lines: return
    c, q = map(int, lines[0].split())
    cache = LFUCache(c)
    for line in lines[1:q+1]:
        parts = line.split()
        if parts[0] == 'PUT':
            cache.put(int(parts[1]), int(parts[2]))
        elif parts[0] == 'GET':
            print(cache.get(int(parts[1])))

if __name__ == '__main__':
    main()
`,
      testCases: [
        {
          input: '2 6\nPUT 1 1\nPUT 2 2\nGET 1\nPUT 3 3\nGET 2\nGET 3',
          expectedOutput: '1\n-1\n3',
          isPublic: true,
          weight: 2,
        },
        {
          input: '1 4\nPUT 2 1\nGET 2\nPUT 3 2\nGET 2',
          expectedOutput: '1\n-1',
          isPublic: true,
          weight: 2,
        },
        {
          input: '3 7\nPUT 10 100\nPUT 20 200\nGET 10\nGET 20\nPUT 30 300\nGET 30\nGET 40',
          expectedOutput: '100\n200\n300\n-1',
          isPublic: false,
          weight: 3,
        },
      ],
    },
    {
      title: 'Grand Finale #2: Maximum Flow in Logistics Highway Network',
      description: `### Problem Scenario
An international logistics carrier transports goods between source distribution warehouse $S$ and destination terminal $T$ across $N$ junctions interconnected by $M$ directed pipelines, each with a maximum capacity $C_i$.

Determine the maximum volume of freight that can be concurrently transported from $S$ to $T$ per unit time without exceeding any conduit capacity.

### Constraints
* $2 \\le N \\le 500$
* $1 \\le M \\le 10^4$
* $1 \\le C_i \\le 10^7$

### Input Format
First line: $N, M, S, T$ (1-indexed nodes).
Next $M$ lines: $u, v, c$ indicating a directed conduit from node $u$ to node $v$ with capacity $c$.

### Output Format
Print a single integer: the maximum flow from $S$ to $T$.`,
      type: 'CODING',
      difficulty: 'HARD',
      points: 100,
      timeLimitMs: 2500,
      memoryLimitMb: 256,
      constraints: 'N <= 500, M <= 10000. Dinic or Edmonds-Karp expected.',
      initialCode: `import sys
from collections import deque

def max_flow(n, source, sink, edges):
    adj = [[] for _ in range(n + 1)]
    cap = {}
    for u, v, c in edges:
        adj[u].append(v)
        adj[v].append(u)
        cap[(u, v)] = cap.get((u, v), 0) + c
        if (v, u) not in cap: cap[(v, u)] = 0

    def bfs():
        parent = {source: None}
        q = deque([source])
        while q:
            cur = q.popleft()
            if cur == sink: break
            for nxt in adj[cur]:
                if nxt not in parent and cap.get((cur, nxt), 0) > 0:
                    parent[nxt] = cur
                    q.append(nxt)
        if sink not in parent: return 0, None
        path = []
        cur = sink
        f = float('inf')
        while cur != source:
            prev = parent[cur]
            f = min(f, cap[(prev, cur)])
            path.append((prev, cur))
            cur = prev
        return f, path

    total = 0
    while True:
        f, path = bfs()
        if f == 0: break
        total += f
        for u, v in path:
            cap[(u, v)] -= f
            cap[(v, u)] += f
    return total

def main():
    data = sys.stdin.read().split()
    if not data: return
    n, m, s, t = map(int, data[:4])
    edges = []
    idx = 4
    for _ in range(m):
        u, v, c = map(int, data[idx:idx+3])
        edges.append((u, v, c))
        idx += 3
    print(max_flow(n, s, t, edges))

if __name__ == '__main__':
    main()
`,
      testCases: [
        {
          input: '4 5 1 4\n1 2 10\n1 3 10\n2 3 2\n2 4 4\n3 4 9',
          expectedOutput: '13',
          isPublic: true,
          weight: 2,
        },
        {
          input: '2 1 1 2\n1 2 50',
          expectedOutput: '50',
          isPublic: true,
          weight: 1,
        },
        {
          input: '6 9 1 6\n1 2 10\n1 3 10\n2 3 2\n2 4 4\n2 5 8\n3 5 9\n4 6 10\n5 4 6\n5 6 10',
          expectedOutput: '19',
          isPublic: false,
          weight: 3,
        },
      ],
    },
    {
      title: 'Grand Finale #3: Optimal Energy Grid Load Partitioning',
      description: `### Problem Scenario
An autonomous smart power grid contains $K$ sub-generators that must power $N$ high-capacity industrial machines. Each machine $i$ requires a known continuous energy burst $E_i$.

Partition the $N$ machines into $K$ disjoint subsets such that the **maximum energy allocated to any single generator is minimized**.

### Constraints
* $1 \\le K \\le N \\le 10^5$
* $1 \\le E_i \\le 10^9$

### Input Format
First line contains integers $N$ and $K$.
Second line contains $N$ space-separated integers $E_1, E_2, \\dots, E_N$.

### Output Format
Print the minimum possible maximum generator load.`,
      type: 'CODING',
      difficulty: 'HARD',
      points: 100,
      timeLimitMs: 2000,
      memoryLimitMb: 256,
      constraints: 'N, K <= 10^5. Binary search over answer range O(N log(sum(E))).',
      initialCode: `import sys

def min_max_load(n, k, energies):
    def feasible(limit):
        count = 1
        cur = 0
        for e in energies:
            if cur + e > limit:
                count += 1
                cur = e
                if count > k: return False
            else:
                cur += e
        return True

    low = max(energies)
    high = sum(energies)
    ans = high
    while low <= high:
        mid = (low + high) // 2
        if feasible(mid):
            ans = mid
            high = mid - 1
        else:
            low = mid + 1
    return ans

def main():
    data = sys.stdin.read().split()
    if not data: return
    n, k = map(int, data[:2])
    energies = list(map(int, data[2:n+2]))
    print(min_max_load(n, k, energies))

if __name__ == '__main__':
    main()
`,
      testCases: [
        {
          input: '5 2\n7 2 5 10 8',
          expectedOutput: '18',
          isPublic: true,
          weight: 2,
        },
        {
          input: '4 3\n1 2 3 4',
          expectedOutput: '4',
          isPublic: true,
          weight: 1,
        },
        {
          input: '6 1\n10 20 30 40 50 60',
          expectedOutput: '210',
          isPublic: false,
          weight: 3,
        },
      ],
    },
  ];
}
