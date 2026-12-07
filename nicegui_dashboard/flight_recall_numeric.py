"""Small stdlib array surface for the pinned pure evaluation functions.

The dashboard has no NumPy dependency. These one-dimensional operations let us
execute the research function bodies unchanged without importing its ML stack.
They are compared with NumPy in the optional research-environment audit test.
"""
from bisect import bisect_left
import math
import statistics
import struct


AP_ADAPTER_VERSION = "binary-uninterpolated-ap-1"


def _pairwise_sum(values):
    """Float64 contiguous reduction order used by NumPy's pairwise sum.

    AP's terms are one-dimensional float64 values. Matching the eight-lane,
    128-element block reduction also matches its final floating-point rounding,
    rather than changing the sum order with Python sum or math.fsum.
    """
    n = len(values)
    if n < 8:
        total = -0.0
        for value in values:
            total += value
        return total
    if n <= 128:
        lanes = list(values[:8])
        stop = n-n%8
        for i in range(8,stop,8):
            for lane in range(8):
                lanes[lane] += values[i+lane]
        total = ((lanes[0]+lanes[1])+(lanes[2]+lanes[3]))+((lanes[4]+lanes[5])+(lanes[6]+lanes[7]))
        for value in values[stop:]:
            total += value
        return total
    middle = n//2
    middle -= middle%8
    return _pairwise_sum(values[:middle])+_pairwise_sum(values[middle:])


def binary_average_precision(labels,scores):
    """Unweighted binary sklearn AP, including tied score groups.

    The native evaluator passes Boolean labels after its own validity mask.
    This is the non-interpolated precision-recall step integral used by
    sklearn.metrics.average_precision_score; it is neither trapezoidal area
    nor an average of per-positive ranks that breaks tied scores.
    """
    if len(labels) != len(scores) or len(labels) == 0:
        raise ValueError("Average precision needs nonempty paired binary observations")
    if any(value not in (False,True) for value in labels) or any(not math.isfinite(value) for value in scores):
        raise ValueError("Average precision needs finite binary observations")
    positives = sum(labels)
    if not positives:
        return 0.0  # sklearn's no-positive-class convention, not missing data.
    ordered = sorted(zip(scores,labels,strict=True),key=lambda pair:pair[0],reverse=True)
    precision,recall = [],[]
    tp = count = 0
    for i,(score,label) in enumerate(ordered):
        tp += int(label)
        count += 1
        if i+1 == len(ordered) or ordered[i+1][0] != score:
            precision.append(tp/count)
            recall.append(tp/positives)
    precision.reverse()
    recall.reverse()
    recall.append(0.0)
    terms = [(recall[i+1]-recall[i])*value for i,value in enumerate(precision)]
    return float(max(0.0,-_pairwise_sum(terms)))


class Array(list):
    def _op(self, other, operation):
        values = other if isinstance(other,(list,tuple)) else [other]*len(self)
        return Array(operation(a,b) for a,b in zip(self,values,strict=True))
    def __add__(self, other): return self._op(other,lambda a,b:a+b)
    def __sub__(self, other): return self._op(other,lambda a,b:a-b)
    def __mul__(self, other): return self._op(other,lambda a,b:a*b)
    def __truediv__(self, other): return self._op(other,lambda a,b:a/b)
    def __ge__(self, other): return self._op(other,lambda a,b:a>=b)
    def __gt__(self, other): return self._op(other,lambda a,b:a>b)
    def __lt__(self, other): return self._op(other,lambda a,b:a<b)
    def __ne__(self, other): return self._op(other,lambda a,b:a!=b)
    def __and__(self, other): return self._op(other,lambda a,b:bool(a) and bool(b))
    def __invert__(self): return Array(not v for v in self)
    def __getitem__(self, index):
        if isinstance(index,(list,tuple)):
            if index and all(type(v) is bool for v in index):
                if len(index) != len(self): raise ValueError("array mask size")
                return Array(v for v,selected in zip(self,index,strict=True) if selected)
            return Array(list.__getitem__(self,i) for i in index)
        value = list.__getitem__(self,index)
        return Array(value) if isinstance(index,slice) else value
    def __setitem__(self,index,value):
        if isinstance(index,(list,tuple)):
            for i,v in zip(index,value,strict=True): list.__setitem__(self,i,v)
        else: list.__setitem__(self,index,value)
    def astype(self, dtype): return Array(dtype(v) for v in self)
    def tolist(self): return list(self)
    def sum(self): return sum(self)
    def any(self): return any(self)


class _R:
    def __getitem__(self, values):
        result = Array()
        for value in values:
            result.extend(value if isinstance(value,(list,tuple)) else [value])
        return result


class _Archive(dict):
    def __enter__(self): return self
    def __exit__(self,*args): return False


class Numeric:
    r_ = _R()
    nan = float("nan")
    inf = float("inf")
    int8 = int
    int32 = int
    @staticmethod
    def float32(value): return struct.unpack("<f",struct.pack("<f",value))[0]
    @staticmethod
    def asarray(values,dtype=None): return Array(dtype(v) if dtype else v for v in values)
    @staticmethod
    def arange(n): return Array(range(n))
    @staticmethod
    def full(n,value): return Array([value]*n)
    @staticmethod
    def zeros(n,dtype=float): return Array(dtype(0) for _ in range(n))
    @staticmethod
    def flatnonzero(values): return Array(i for i,v in enumerate(values) if v)
    @staticmethod
    def searchsorted(values,queries): return Array(bisect_left(values,q) for q in queries)
    @staticmethod
    def median(values): return statistics.median(values)
    @staticmethod
    def rint(values): return Array(round(v) for v in values)
    @staticmethod
    def maximum(a,b):
        values = a if isinstance(a,(list,tuple)) else b
        left = a if isinstance(a,(list,tuple)) else [a]*len(values)
        right = b if isinstance(b,(list,tuple)) else [b]*len(values)
        return Array(max(x,y) for x,y in zip(left,right,strict=True))
    @staticmethod
    def select(masks,choices,default=0):
        return Array(next((v for mask,v in zip(masks,choices,strict=True) if mask[i]),default)
                     for i in range(len(masks[0])))
    @staticmethod
    def where(mask,a,b):
        left = a if isinstance(a,(list,tuple)) else [a]*len(mask)
        right = b if isinstance(b,(list,tuple)) else [b]*len(mask)
        return Array(x if selected else y for selected,x,y in zip(mask,left,right,strict=True))
    @staticmethod
    def load(archive,allow_pickle=False): return _Archive(archive)
    @staticmethod
    def isfinite(values): return Array(math.isfinite(v) for v in values)
    @staticmethod
    def concatenate(values): return Array(item for group in values for item in group)


numeric = Numeric()
