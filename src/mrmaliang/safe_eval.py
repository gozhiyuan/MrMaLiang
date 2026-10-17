"""Bounded arithmetic evaluator for equation spot checks. Never uses eval/sympify.

Floats only, an AST node allowlist, ≤500 chars, ≤200 nodes, |exponent| ≤ 64 and |value| ≤ 1e300: every
evaluation is O(nodes), so no subprocess is needed to bound it.
"""

from __future__ import annotations

import ast
import math
import operator

MAX_CHARS, MAX_NODES, MAX_EXP, MAX_ABS = 500, 200, 64, 1e300
FUNCS = {"sqrt": math.sqrt, "log": math.log, "exp": math.exp, "sin": math.sin, "cos": math.cos}
BINOPS = {ast.Add: operator.add, ast.Sub: operator.sub, ast.Mult: operator.mul, ast.Div: operator.truediv,
          ast.Pow: operator.pow}
UNOPS = {ast.USub: operator.neg, ast.UAdd: operator.pos}


class EvalRejected(Exception):
    pass


def _check(v: float) -> float:
    if not math.isfinite(v) or abs(v) > MAX_ABS:
        raise EvalRejected("value out of bounds")
    return v


def evaluate(expr: str, variables: dict[str, float]) -> float:
    if len(expr) > MAX_CHARS:
        raise EvalRejected("expression too long")
    try:
        tree = ast.parse(expr, mode="eval")
    except SyntaxError as e:
        raise EvalRejected(f"syntax: {e}") from None
    if sum(1 for _ in ast.walk(tree)) > MAX_NODES:
        raise EvalRejected("expression too large")

    def ev(n) -> float:
        if isinstance(n, ast.Expression):
            return ev(n.body)
        if isinstance(n, ast.Constant) and type(n.value) in (int, float):
            return _check(float(n.value))
        if isinstance(n, ast.Name):
            if n.id not in variables:
                raise EvalRejected(f"undeclared variable {n.id}")
            return _check(float(variables[n.id]))
        if isinstance(n, ast.UnaryOp) and type(n.op) in UNOPS:
            return UNOPS[type(n.op)](ev(n.operand))
        if isinstance(n, ast.BinOp) and type(n.op) in BINOPS:
            left, right = ev(n.left), ev(n.right)
            if isinstance(n.op, ast.Pow) and abs(right) > MAX_EXP:
                raise EvalRejected("exponent too large")
            try:
                return _check(BINOPS[type(n.op)](left, right))
            except (OverflowError, ZeroDivisionError, ValueError) as e:
                raise EvalRejected(str(e)) from None
        if isinstance(n, ast.Call) and isinstance(n.func, ast.Name) and n.func.id in FUNCS \
                and len(n.args) == 1 and not n.keywords:
            try:
                return _check(FUNCS[n.func.id](ev(n.args[0])))
            except (ValueError, OverflowError) as e:
                raise EvalRejected(str(e)) from None
        raise EvalRejected(f"disallowed syntax: {type(n).__name__}")

    return ev(tree)
