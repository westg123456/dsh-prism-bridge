import sys
from pathlib import Path
from math import isclose, log10, sqrt
sys.path.insert(0,str(Path(__file__).resolve().parents[1]))
from figure_stats import fit_dose,comparisons,summarize,cells,dose_log

def bad(fn):
    try:
        fn()
    except ValueError:
        return
    raise AssertionError("expected validation error")

def near(x,y):
    assert isclose(x,y,rel_tol=1e-7,abs_tol=1e-8),(x,y)

x=[.001,.01,.1,1,10,100,1000]
z=[dose_log(a,"raw") for a in x]
for mid in [.25,1,7.25]:
    for hill in [-.85,1.3]:
        y=[4+96/(1+(mid/a)**hill) for a in x]
        fit=fit_dose(z,y,"inhibition" if hill<0 else "stimulation","nM")
        near(fit["estimate"],mid)
        near(fit["top"],100)
        near(fit["bottom"],4)
        near(fit["hillSlope"],hill)
        near(fit["rSquared"],1)
        assert fit["status"]=="ok"
        for a,u in zip(x,z):
            near(dose_log(log10(a),"log10"),u)
bad(lambda: dose_log(0,"raw"))
bad(lambda: dose_log(-1,"raw"))
bad(lambda: fit_dose(z,[1]*7,"inhibition","nM"))
bad(lambda: fit_dose(z,list(range(7)),"inhibition","nM"))
bad(lambda: fit_dose([0,0,1,2,3],[0,1,2,3,4],"stimulation","nM"))
outside=fit_dose(z,[1+10/(1+2000/a) for a in x],"stimulation","nM")
assert outside["status"]=="review" and outside["approximateCI95"] is None
assert "Midpoint outside measured range" in outside["review"]
series={"name":"a","subcolumns":[[1,2,3,4,None],[7,None,4,1,5]],"excluded":[[False]*5,[False,False,True,False,False]]}
rows,info=cells({"x":[0,1,2,None,4],"xExcluded":[True,False,False,False,False]},series,True)
assert rows==[(1,2.),(2,3.),(4,5.)]
assert (info["n"],info["missing"],info["excluded"])==(3,4,3)
near(summarize([1,2,3],"sd")["halfWidth"],1)
near(summarize([1,2,3],"sem")["halfWidth"],1/sqrt(3))
near(summarize([1,2,3],"ci95")["halfWidth"],2.4841377117)
assert summarize([1],"sd")["halfWidth"] is None
groups={k:dict(enumerate(v)) for k,v in {"A":[1,2,3],"B":[4,5,6],"C":[2,3,4]}.items()}
ab={"a":"A","b":"B","test":"welch"}
ac={"a":"A","b":"C","test":"welch"}
r=comparisons([ac,ab],groups,"stars")
near(r[1]["rawP"],.02131164113)
near(r[1]["p"],.04262328226)
near(r[0]["p"],.2878641347)
assert [v["label"] for v in r]==["ns","*"]
bad(lambda:comparisons([ab,dict(a="B",b="A",test="welch")],groups,"stars"))
bad(lambda:comparisons([ab,dict(a="A",b="C",p=.05)],groups,"stars"))
bad(lambda:comparisons([dict(**ab,p=.1)],groups,"stars"))
bad(lambda:comparisons([{**ab,"test":"paired"}],groups,"stars"))
for p,expected in [(1,"ns"),(.05,"*"),(.01,"**"),(.001,"***"),(.0001,"****")]:
    assert comparisons([dict(a="A",b="B",p=p)],groups,"stars")[0]["label"]==expected
for sign,name in [(1,"stimulation"),(-1,"inhibition")]:
    yy=[12+36/(1+(2./a)**sign) for a in x]
    fixed=fit_dose(z,yy,name,"nM","3pl")
    near(fixed["estimate"],2.)
    assert fixed["hillSlope"]==sign and fixed["df"]==len(z)-3
print("math OK")
