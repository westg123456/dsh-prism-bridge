"""Deterministic summaries, explicit comparisons and variable-slope 4PL fits."""

import math
import numpy as np
from scipy import stats
from scipy.special import expit
from scipy.optimize import least_squares


def require(condition, message):
    if not condition:
        raise ValueError(message)


def cells(data, series, xy):
    """Treat exclusion and missing as separate counts, retain the row key."""
    kept, excluded, missing = [], 0, 0
    for sub, flags in zip(series["subcolumns"], series["excluded"], strict=True):
        for i, (val, flag) in enumerate(zip(sub, flags, strict=True)):
            if flag or (xy and i < len(data["x"]) and data["xExcluded"][i]):
                excluded += 1
            elif val is None or (xy and data["x"][i] is None):
                missing += 1
            else:
                kept.append((i, float(val)))
    require(kept, series["name"] + " has no usable observations")
    return kept, dict(name=series["name"], n=len(kept), excluded=excluded, missing=missing)


def summarize(values, error):
    n = len(values)
    m = float(np.mean(values))
    sd = float(np.std(values, ddof=1)) if n > 1 else None
    half = None
    if sd is not None and error != "none":
        half = sd if error == "sd" else sd / math.sqrt(n)
        if error == "ci95":
            half *= float(stats.t.ppf(0.975, n-1))
    return dict(n=n, mean=m, sd=sd, halfWidth=half)


def comparisons(requests, groups, mode):
    if not requests:
        return []
    results, seen = [], set()
    for req in requests:
        a, b = req["a"], req["b"]
        require(a in groups and b in groups and a != b, "Unknown or identical comparison groups")
        key = frozenset((a, b))
        require(key not in seen, "Duplicate comparison")
        seen.add(key)
        require(("p" in req) != ("test" in req), "Choose one supplied P or one explicit test for each pair")
        if "p" in req:
            results.append(dict(a=a, b=b, method="supplied", p=req["p"], adjustment="as supplied"))
            continue
        method = req["test"]
        va, vb = groups[a], groups[b]
        detail = dict(a=a, b=b, method=method, alternative="two-sided")
        if method == "paired":
            keys = sorted(set(va) & set(vb))
            require(len(keys) >= 2, "At least two complete pairs required")
            x, y = [va[k] for k in keys], [vb[k] for k in keys]
            require(np.ptp(np.subtract(x, y)) > 0, "Paired differences have zero variance")
            detail.update(nPairs=len(keys), pairedRows=[k+1 for k in keys])
            test = stats.ttest_rel(x, y)
        else:
            x, y = list(va.values()), list(vb.values())
            require(min(len(x), len(y)) >= 2, "Welch test requires at least two observations in each group")
            require(np.ptp(x) > 0 or np.ptp(y) > 0, "Both groups have zero variance")
            detail.update(nA=len(x), nB=len(y))
            test = stats.ttest_ind(x, y, equal_var=False)
        require(np.isfinite(test.pvalue) and np.isfinite(test.statistic), "Test is undefined for these observations")
        detail.update(rawP=float(test.pvalue), t=float(test.statistic), df=float(test.df))
        results.append(detail)
    methods = {r["method"] for r in results}
    require(len(methods) == 1, "Use one comparison method in a panel. Do not mix supplied and calculated P values")
    if "supplied" not in methods:
        # Holm step-down correction within this panel. Restore the requested display order.
        running = 0.
        for rank, result in enumerate(sorted(results, key=lambda item: item["rawP"])):
            running = min(1., max(running, (len(results)-rank)*result["rawP"]))
            result.update(p=running, adjustment="Holm" if len(results) > 1 else "none")
    for item in results:
        p = item["p"]
        label = "****" if p <= 1e-4 else "***" if p <= 1e-3 else "**" if p <= .01 else "*" if p <= .05 else "ns"
        if mode == "exact":
            label = "P < 0.0001" if p < .0001 else f"P = {p:.3g}"
        item["label"] = label
    return results


def dose_log(value, scale):
    if scale == "raw":
        require(value > 0, "Raw dose must be positive. Put vehicle/zero controls in a separate panel or explicitly exclude them")
        value = math.log10(value)
    require(-80 <= value <= 80, "Dose outside supported log10 range [-80, 80]")
    return value


def logistic(z, bottom, span, center, hill):
    return bottom + span * expit(math.log(10.) * hill * (z - center))


def fit_dose(z, y, direction, unit, model="4pl"):
    """Unweighted nonlinear least squares on observations, not per-dose means."""
    z, y = np.asarray(z, dtype=float), np.asarray(y, dtype=float)
    unique = np.unique(z)
    require(model in ("3pl","4pl"), "Choose 3pl or 4pl")
    size = 3 if model == "3pl" else 4
    require(len(unique) > size, f"{model.upper()} requires at least {size+1} distinct usable doses")
    lo, hi = float(unique[0]), float(unique[-1])
    scale, shift = float(np.ptp(y)), float(np.min(y))
    require(hi-lo > 1e-6 and scale > 0, "Dose-response or concentration range is flat")
    y0 = (y - shift) / scale
    up = direction == "stimulation"
    sign, metric = (1., "EC50") if up else (-1., "IC50")
    require(sign * np.dot(z-z.mean(), y0-y0.mean()) > 0, "Data trend conflicts with requested dose direction")
    def slope(q):
        return 1. if size == 3 else q[3]
    def residual(q):
        return logistic(z, q[0], q[1], q[2], sign*slope(q)) - y0
    def jacobian(q):
        a = math.log(10.) * sign
        fraction = expit(a * slope(q) * (z-q[2]))
        w = q[1]*a*fraction*(1.-fraction)
        return np.column_stack((np.ones_like(z), fraction, -w*slope(q), w*(z-q[2])))[:, :size]
    seeds = [float(np.median(unique)), float(z[np.argmin(abs(y0-.5))]), .5*(lo+hi)]
    fits = []
    for m, h in zip(seeds, (1., .55, 2.)):
        solution = least_squares(residual, [0., 1., m, h][:size], jac=jacobian,
            bounds=([-20., 1e-7, lo-5., .01][:size], [1., 40., hi+5., 25.][:size]),
            x_scale="jac", max_nfev=800, ftol=1e-12, xtol=1e-12, gtol=1e-12)
        if solution.success and np.isfinite(solution.cost):
            fits.append(solution)
    require(fits, model.upper()+" failed to converge")
    solution = min(fits, key=lambda f: f.cost)
    b, width, center = map(float, solution.x[:3])
    h = float(slope(solution.x))
    bottom, top = shift+scale*b, shift+scale*(b+width)
    hill, c50 = sign*h, 10.**center
    sse = 2.*solution.cost
    r2 = 1.-sse/np.sum((y0-y0.mean())**2)
    cond = np.linalg.cond(solution.jac)
    issues = []
    if not lo < center < hi:
        issues.append("Midpoint outside measured range")
    if np.count_nonzero(unique < center) < 2 or np.count_nonzero(unique > center) < 2:
        issues.append("Fewer than two dose levels on one side of midpoint")
    if any(solution.active_mask) or h <= .01001 or h >= 24.999 or cond > 1.e8 or np.linalg.matrix_rank(solution.jac) < size:
        issues.append("Bounds or poor parameter identifiability")
    if r2 < .5:
        issues.append("Weak agreement with observations (R squared below 0.5)")
    ci = None
    if not issues and sse > 1.e-24:
        # Local linearization in log space. No interval if the residual variance vanishes.
        dof = len(y)-size
        stderr = np.linalg.norm(np.linalg.pinv(solution.jac)[2]) * math.sqrt(sse/dof)
        margin = float(stats.t.ppf(.975, dof)*stderr)
        if math.isfinite(margin) and margin < 80:
            ci = [10.**(center-margin), 10.**(center+margin)]
        if ci is None or center-margin < lo or center+margin > hi:
            issues.append("Approximate 95% interval extends beyond measured range")
    return dict(metric=metric, estimate=c50, unit=unit, log10Estimate=center,
                hillSlope=hill, bottom=bottom, top=top, rSquared=float(r2),
                approximateCI95=ci, n=len(y), distinctDoses=len(unique), review=issues,
                status="review" if issues else "ok",
                model=model, df=len(y)-size, method=model.upper()+", ordinary least squares on individual observations",
                ciMethod="t interval from local Jacobian on log10 scale, back-transformed")
