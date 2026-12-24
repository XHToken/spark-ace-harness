"""Numeric literals used by fee comparisons and relative reporting windows."""
from decimal import Decimal

DIGITS='零一二三四五六七八九'


def number(s):
    s=s.replace('两','二').replace('〇','零')
    for unit,factor in (('亿',100000000),('万',10000)):
        if unit in s:
            high,low=s.split(unit,1)
            return number(high)*factor+(number(low) if low else 0)
    if not s:
        raise ValueError('missing numeric operand')
    if s[0].isdigit():
        return Decimal(s)
    total=part=0
    for c in s:
        if c in DIGITS:
            part=part*10+DIGITS.index(c)
        else:
            total+=(part or 1)*{'十':10,'百':100,'千':1000}[c]
            part=0
    return total+part
