"""Publication renderer. Only accepts validated figure requests over standard input."""

import json
import math
import sys
import warnings
from pathlib import Path
import xml.etree.ElementTree as ET

sys.path.insert(0, str(Path(__file__).resolve().parent))
try:
    import numpy as np
    import scipy
    import matplotlib as mpl
    mpl.use("Agg")
    from matplotlib.figure import Figure
    from matplotlib.backends.backend_agg import FigureCanvasAgg
    from matplotlib import font_manager as fm, ticker, colors
    from PIL import Image
    from pypdf import PdfReader
    from figure_stats import require, cells, comparisons, summarize, logistic, fit_dose, dose_log

except ImportError as error:
    reason = str(error)
    if "DLL load failed" in reason and any(s in reason.lower() for s in (
          "being used by another process", "另一个程序正在使用", "另一個處理程序正在使用", "winerror 32")):
        print("Publication environment temporarily locked", file=sys.stderr)
        sys.exit(75)
    raise

INK = "#202930"
MARKERS = ["o", "s", "^", "D", "v", "P", "X", "h"]
MM = 25.4
PREVIEW = 152.4  # 6 px per mm, layout measurement only


def tint(color, strength=.29):
    return tuple(1. - strength*(1.-np.asarray(colors.to_rgb(color))))


def appearance(style, panel):
    return {k:panel.get(k, v) for k,v in style.items()}


def limits(ax, which, spec, extent, baseline=False):
    low, high = map(float, extent)
    islog = spec.get("scale") == "log"
    if islog:
        require(low > 0, f"{which} log axis includes nonpositive values or error bars")
        getattr(ax, "set_"+which+"scale")("log")
    axis = getattr(ax, which+"axis")
    if islog:
        axis.set_major_locator(ticker.LogLocator(base=10, numticks=7))
        axis.set_major_formatter(ticker.FuncFormatter(lambda t, _: f"{t:.5g}" if t>0 else ""))
        if high/low <= 10 and high > low:
            axis.set_major_locator(ticker.FixedLocator(np.geomspace(low,high,4)))
    else:
        axis.set_major_locator(ticker.MaxNLocator(nbins=5, min_n_ticks=3))
        axis.get_major_formatter().set_useOffset(False)
    interval = spec.get("interval")
    ticks = spec.get("ticks")
    require(not(interval and (islog or ticks)), "Use interval only for linear axes without explicit ticks")
    if ticks:
        require(all(b>a for a,b in zip(ticks,ticks[1:])) and (not islog or ticks[0]>0), "Ticks must be increasing and valid for axis scale")
        axis.set_major_locator(ticker.FixedLocator(ticks))
    if islog:
        pad = max(.06*(math.log10(high)-math.log10(low)),.06)
        minimum, maximum = low/10**pad, high*10**pad
    else:
        pad = (high-low)*.095 if high > low else max(abs(high)*.1, .1)
        minimum, maximum = low-pad, high+pad
        if baseline and low == 0:
            minimum = 0
        if baseline and high == 0 and low < 0:
            maximum = 0
    minimum, maximum = spec.get("min",minimum), spec.get("max",maximum)
    require(minimum < maximum and (not islog or minimum > 0), "Axis limits invalid")
    tol = max(abs(low),abs(high),1.e-60)*1.e-10
    require(minimum <= low+tol and maximum >= high-tol, "Axis would clip observations, error bars or baseline")
    if ticks:
        require(minimum <= ticks[0] and maximum >= ticks[-1], "Explicit ticks outside displayed range")
    if interval:
        require(1 <= (maximum-minimum)/interval <= 24, "Choose an interval giving 2-25 major ticks")
        axis.set_major_locator(ticker.FixedLocator(minimum+interval*np.arange(math.floor((maximum-minimum)/interval+1.e-9)+1)))
    getattr(ax, "set_"+which+"lim")(minimum,maximum)


def brackets(ax, results, names, extent, style, spec):
    if not results:
        return
    lo, hi = ax.get_ylim()
    log = ax.get_yscale() == "log"
    transform = math.log10 if log else float
    t0, t1 = transform(lo), transform(hi)
    peak = transform(max(extent))
    step = .115 * style["fontSize"]/8
    fraction = .065 + step*len(results)
    require(fraction < .72, "Too many significance brackets. Split into panels or reduce font size")
    if "max" in spec:
        require((t1 - peak)/(t1 - t0) >= fraction-.01, "Raise Y maximum to leave room for comparison labels")
    else:
        new_hi = max(t1, t0+(peak-t0)/(1.-fraction))
        ax.set_ylim(lo,10**new_hi if log else new_hi)
        if spec.get("interval"):
            count = math.floor((new_hi-lo)/spec["interval"]+1.e-9)+1
            require(count <= 25,"Too many Y ticks")
            ax.yaxis.set_major_locator(ticker.FixedLocator(lo+np.arange(count)*spec["interval"]))
    trans = ax.get_xaxis_transform()
    for i, pair in enumerate(results):
        a,b = sorted([names.index(pair["a"]), names.index(pair["b"])])
        height = 1.-step*(len(results)-i)
        ax.plot([a,a,b,b],[height-.023,height,height,height-.023],transform=trans,
                linewidth=.7, color=INK, solid_capstyle="butt",clip_on=False)
        ax.text((a+b)/2,height+.004,pair["label"],ha="center",va="bottom",transform=trans,
                fontsize=style["fontSize"]*(.9 if pair["label"][0] != "*" else 1.14),gid="comparison")



def spread_points(ax):
    """Move only in X, in physical marker units; keep sparse violin tails in the envelope."""
    for artist, col, half, sizes in getattr(ax,"_point_sets",[]):
        offsets=artist.get_offsets().copy()
        scale=abs(ax.transData.transform((1,1))[0]-ax.transData.transform((0,1))[0])
        gap=(sizes+.65)*ax.figure.dpi/72
        y_px=ax.transData.transform(offsets)[:,1]
        widths=np.maximum(.007,half-.55*gap/scale)
        center=np.minimum(widths*.55,.86*gap/scale)
        seeds=((np.arange(len(offsets))*.61803398875+.23)%1.-.5)*2
        preferred=np.sign(seeds)*(center+(widths-center)*np.abs(seeds))
        distances=preferred.copy()
        if len(offsets) <= 500:
            previous=[]
            for k in np.argsort(widths,kind="stable"):
                neighbors=[j for j in previous if abs(y_px[k]-y_px[j])<gap]
                if neighbors:
                    trial=np.linspace(-widths[k],widths[k],45)
                    trial=trial[np.abs(trial)>=center[k]-.0001]
                    nearest=np.min(np.hypot((trial[:,None]-distances[neighbors])*scale,
                                            y_px[k]-y_px[neighbors]),axis=1)
                    merit=np.minimum(nearest,gap)-.05*abs(trial-preferred[k])*scale
                    distances[k]=trial[np.argmax(merit)]
                previous.append(k)
        offsets[:,0]=col+distances
        artist.set_offsets(offsets)

def categorical(ax, panel, style, report):
    data = panel["data"]
    kind = panel["type"]
    names = [s["name"] for s in data["ys"]]
    err = style["error"] if kind=="bar" else "none"
    report.update(error=err, groups=[])
    if kind == "box":
        report["summary"] = "Median, Q1-Q3, whiskers to last values inside 1.5 IQR fences"
    if kind == "violin":
        report["summary"] = "Scott Gaussian KDE within observations, median and IQR"
    groups, labels, extent = {}, [], []
    for i, series in enumerate(data["ys"]):
        rows, info = cells(data, series, False)
        name = info["name"]
        groups[name] = dict(rows)
        vals = np.asarray([v for _,v in rows])
        stats = summarize(vals,err)
        q1,med,q3 = np.percentile(vals,[25,50,75]).tolist()
        info.update(stats, median=med, q1=q1, q3=q3)
        report["groups"].append(info)
        labels.append(name+(f"\nn = {info['n']}" if style["showN"] else ""))
        extent.extend([min(vals),max(vals)])
        color = style["palette"][i%len(style["palette"])]
        edge = style["lineWidth"]
        if kind=="bar":
            avg, delta = stats["mean"], stats["halfWidth"]
            ax.bar(i,avg,.62,edgecolor=color,linewidth=edge,color=tint(color,.23),zorder=2)
            extent.append(0.)
            if delta is not None:
                extent.extend([avg-delta,avg+delta])
                ax.errorbar(i,avg,yerr=delta,fmt="none",ecolor=INK,elinewidth=edge*.85,
                            capthick=edge*.85,capsize=3,zorder=5)
            elif err!="none":
                report["warnings"].append(name+" has n=1, error bar omitted")
        elif kind=="box":
            ax.boxplot([vals],positions=[i],widths=.55,patch_artist=True,manage_ticks=False,
                showfliers=not style["showPoints"],whis=1.5,
                boxprops=dict(edgecolor=color,facecolor=tint(color,.22),linewidth=edge),
                medianprops=dict(color=INK,linewidth=edge*1.3),
                whiskerprops=dict(color=color,linewidth=edge),capprops=dict(color=color,linewidth=edge))
        else:
            require(len(vals)>=3 and np.ptp(vals)>0,"Violin needs 3+ non-constant observations per group")
            v = ax.violinplot([vals],positions=[i],widths=.78,showextrema=False,points=140,bw_method="scott")
            for body in v["bodies"]:
                body.set_facecolor(tint(color,.28))
                body.set_linewidth(edge)
                body.set_edgecolor(color)
                body.set_alpha(1)
            ax.plot([i,i],[q1,q3],color=INK,lw=edge*2.2,solid_capstyle="round",zorder=5)
            ax.plot(i,med,"o",ms=3,mec=INK,mfc="white",zorder=6)
        if style["showPoints"]:
            half=np.full(len(vals),.28 if kind=="bar" else .25)
            if kind=="violin":
                path=v["bodies"][0].get_paths()[0].vertices
                outer=path[path[:,0]>=i]
                outer=outer[np.argsort(outer[:,1])]
                half=np.interp(vals,outer[:,1],outer[:,0]-i)
            artist=ax.scatter(np.full(len(vals),float(i)),vals,s=style["markerSize"]**2,marker=MARKERS[i%8],color=color,
                              edgecolors="white",linewidths=.38,alpha=.88,zorder=4,rasterized=len(vals)>1500)
            if not hasattr(ax,"_point_sets"):
                ax._point_sets=[]
            ax._point_sets.append((artist,i,half,style["markerSize"]))
    ax.set_xticks(range(len(names)),labels)
    ax.set_xlim(-.6,len(names)-.4)
    ax.tick_params(axis="x",length=0,pad=4)
    spec=panel.get("yAxis",{})
    limits(ax,"y",spec,[min(extent),max(extent)],kind=="bar")
    if kind=="bar" and min(extent)<0<max(extent):
        ax.axhline(0,color=INK,linewidth=.6)
    tests = comparisons(panel.get("comparisons"),groups,panel.get("significance","stars"))
    report["comparisons"] = tests
    brackets(ax,tests,names,extent,style,spec)


def curves(ax,panel,style,report):
    dose = panel["type"] == "dose"
    scale = panel.get("inputScale","raw")
    data = panel["data"]
    report.update(error=style["error"],groups=[])
    if dose:
        report.update(inputScale=scale,direction=panel["direction"],unit=panel["unit"])
    xs,ys = [], []
    for i,series in enumerate(data["ys"]):
        rows,info = cells(data,series,True)
        name = series["name"]
        pairs = [(float(data["x"][j]),v) for j,v in rows]
        if dose:
            pairs=[(dose_log(x,scale),v) for x,v in pairs]
        by_x = {}
        for x,v in pairs:
            by_x.setdefault(x,[]).append(v)
        xval = sorted(by_x)
        xplot = [10.**x if dose else x for x in xval]
        point_stats = [dict(x=x,**summarize(by_x[z],style["error"])) for z,x in zip(xval,xplot)]
        info["points"] = point_stats
        mean = [s["mean"] for s in point_stats]
        errors = [s["halfWidth"] for s in point_stats]
        raw_x,raw_y = zip(*pairs)
        xs.extend(xplot)
        ys.extend(raw_y)
        color = style["palette"][i%len(style["palette"])]
        marker = MARKERS[i%8]
        label = name
        counts = [s["n"] for s in point_stats]
        if style["showN"]:
            ntext = str(counts[0]) if min(counts)==max(counts) else f"{min(counts)}–{max(counts)}"
            label += f" (n = {ntext})"
        if style["showPoints"] and max(counts)>1:
            ax.scatter([10.**v for v in raw_x] if dose else raw_x,raw_y,s=style["markerSize"]**2*.5,
                       marker=marker,color=color,alpha=.36,lw=0,clip_on=False,zorder=2,rasterized=len(raw_x)>1500)
        ls = ["-","--","-.",":"][i%4]
        if dose:
            fit = fit_dose(raw_x,raw_y,panel["direction"],panel["unit"],panel.get("model","4pl"))
            info["fit"] = fit
            z = np.linspace(xval[0],xval[-1],400)
            curve=logistic(z,fit["bottom"],fit["top"]-fit["bottom"],fit["log10Estimate"],fit["hillSlope"])
            ys.extend([curve.min(),curve.max()])
            ax.plot(10.**z,curve,color=color,lw=style["lineWidth"],ls=ls,zorder=3)
            if fit["review"]:
                label += "   "+fit["metric"]+" · review"
                report["warnings"].extend([name+" — "+m for m in fit["review"]])
            else:
                label += f"   {fit['metric']} = {fit['estimate']:.3g} {fit['unit']}"
                mid = (fit["top"]+fit["bottom"])/2
                ax.plot([fit["estimate"],fit["estimate"]],[min(curve),mid],lw=.75,
                        ls=(0,(2,2)),color=color,alpha=.7,zorder=1)
        ax.plot(xplot,mean,color=color,marker=marker,ms=style["markerSize"],ls="none" if dose else ls,
                markeredgecolor="white",markeredgewidth=.45,clip_on=False,lw=style["lineWidth"],label=label,zorder=4)
        mask = [j for j,v in enumerate(errors) if v is not None]
        if mask:
            for j in mask:
                ys.extend([mean[j]-errors[j],mean[j]+errors[j]])
            ax.errorbar([xplot[j] for j in mask],[mean[j] for j in mask],
                        yerr=[errors[j] for j in mask],fmt="none",ecolor=color,elinewidth=.85*style["lineWidth"],
                        capsize=2,capthick=.8*style["lineWidth"],zorder=3)
        if style["error"]!="none" and min(counts)<2:
            report["warnings"].append(name+" has singleton X levels, no error bars there")
        report["groups"].append(info)
    xaxis=panel.get("xAxis",{})
    limits(ax,"x",{**xaxis,"scale":"log"} if dose else xaxis,[min(xs),max(xs)])
    limits(ax,"y",panel.get("yAxis",{}),[min(ys),max(ys)])
    leg = style["legend"]
    if leg!="none":
        kw = dict(borderaxespad=0,handlelength=1.5,handletextpad=.35,columnspacing=.9,
                  fontsize=style["fontSize"]*.91,frameon=False, borderpad=.12)
        if leg=="right":
            ax.legend(loc="center left",bbox_to_anchor=(1.035,.5),**kw)
        elif leg=="inside":
            ax.legend(loc="best",**kw)
        else:
            loc, y = ("lower center",1.025) if leg=="top" else ("upper center",-.035)
            ax.legend(loc=loc,bbox_to_anchor=(.5,y),ncols=1 if dose else min(len(data["ys"]),3),**kw)


def plot_image(ax, panel, report, width):
    with Image.open(panel["file"], formats=["PNG","TIFF"]) as src:
        require(src.width*src.height <= 24_000_000 and getattr(src,"n_frames",1)==1,
                "Image panel requires a single PNG/TIFF up to 24 megapixels")
        require(src.mode in ("L","LA","RGB","RGBA","P"),"Use a display-ready image, not a high-bit-depth measurement file")
        src.load()
        ax.imshow(np.asarray(src.convert("RGBA")),aspect="equal",interpolation="none")
        report.update(inputPixels=[src.width,src.height])
        if src.width/(width/MM) < 300:
            report["warnings"].append("Input image may be below 300 effective dpi at placement width")
    ax.set_axis_off()


def layout(panels, columns, style, custom):
    row, col = 0, 0
    grid = []
    for panel in panels:
        span = panel.get("span",1)
        if col+span > columns:
            row+=1
            col=0
        grid.append((row,col,span))
        col+=span
    rows = row+1
    gap = style["gapMm"]
    width = style["widthMm"]
    height = custom or rows*style["panelHeightMm"]
    cw = (width-(columns-1)*gap)/columns
    ch = (height-(rows-1)*gap)/rows
    require(height<=450 and ch>=40 and cw>=42, "Use fewer rows/columns or increase panel dimensions")
    require(width*height*(style["dpi"]/MM)**2 <= 40_000_000, "Page exceeds 40 megapixels. Reduce DPI or size")
    return width,height,[(c*(cw+gap),height-(r+1)*ch-r*gap,s*cw+(s-1)*gap,ch,r,c) for r,c,s in grid]


def position(ax,box,margins,width,height):
    x,y,w,h=box[:4]
    l,b,r,t=margins
    require(w-l-r>=20 and h-b-t>=16,"Panel too small. Increase size or reduce columns, font or legend")
    ax.set_position([(x+l)/width,(y+b)/height,(w-l-r)/width,(h-b-t)/height])


def intersects(a,b,pad=0):
    return a.x0 < b.x1+pad and a.x1 > b.x0-pad and a.y0 < b.y1+pad and a.y1 > b.y0-pad


def measure(fig,items,width,height):
    """Reserve measured margins in physical units; align plots by row and column."""
    canvas=fig.canvas
    unit=fig.dpi/MM
    for turn in range(4):
        canvas.draw()
        renderer=canvas.get_renderer()
        margins=[]
        for ax,box,heading,options,report in items:
            if report["type"]=="image":
                margins.append([1,1,1,heading+1])
                continue
            leg=ax.get_legend()
            if leg and options["legend"]=="bottom":
                low=ax.xaxis.get_tightbbox(renderer).y0
                leg.set_bbox_to_anchor((.5,(low-ax.bbox.y0-4)/ax.bbox.height))
            outer=ax.get_tightbbox(renderer)
            inner=ax.bbox
            margins.append([max(0,inner.x0-outer.x0)/unit+1.8,max(0,inner.y0-outer.y0)/unit+1.6,
                            max(0,outer.x1-inner.x1)/unit+2.,max(0,outer.y1-inner.y1)/unit+heading+1.5])
        for i,(ax,box,heading,opt,report) in enumerate(items):
            group=margins[i].copy()
            if report["type"]!="image":
                for j,(_,other,_,_,rep) in enumerate(items):
                    if rep["type"]=="image":
                        continue
                    if box[5]==other[5] and box[2]==other[2]:
                        for k in (0,2):
                            group[k]=max(group[k],margins[j][k])
                    if box[4]==other[4]:
                        for k in (1,3):
                            group[k]=max(group[k],margins[j][k])
            position(ax,box,group,width,height)
    canvas.draw()
    renderer=canvas.get_renderer()
    for text in fig.texts:
        bounds=text.get_window_extent(renderer)
        require(bounds.x0>=0 and bounds.x1<=fig.bbox.x1 and bounds.y1<=fig.bbox.y1 and bounds.width<=text._available,
                "Panel heading is too long. Shorten title or widen panel")
    for ax,(x,y,w,h,_,_),heading,options,report in items:
        bb=ax.get_tightbbox(renderer)
        msg="Panel "+report["id"]+" needs more space. Shorten labels or change size, legend, angle or ticks"
        require(bb.x0>=x*unit and bb.y0>=y*unit and bb.x1<=(x+w)*unit and bb.y1<=(y+h-heading+.5)*unit,msg)
        if report["type"]=="image":
            continue
        spread_points(ax)
        for axis in (ax.xaxis,ax.yaxis):
            labels=[t.get_window_extent(renderer) for t in axis.get_majorticklabels() if t.get_visible() and t.get_text()]
            require(not any(intersects(a,b,1) for a,b in zip(labels,labels[1:])),msg)
        brackets=[t.get_window_extent(renderer) for t in ax.texts if t.get_gid()=="comparison"]
        require(not any(intersects(a,b,1) for a,b in zip(brackets,brackets[1:])),msg)
        require(all(t.y1<=ax.bbox.y1+1 and t.x0>=ax.bbox.x0 and t.x1<=ax.bbox.x1 for t in brackets),msg)
        report["limits"]={"x":list(map(float,ax.get_xlim())),"y":list(map(float,ax.get_ylim()))}


def prepare(req):
    style,panels,columns = req["style"],req["panels"],req["columns"]
    font=style["font"]
    fm.findfont(font, fallback_to_default=False)
    fonts=list(dict.fromkeys([font,"Microsoft YaHei","DejaVu Sans"]))
    size=style["fontSize"]
    mpl.rcParams.update({
        "font.family":fonts,"font.size":size,"axes.labelsize":size,"axes.labelpad":3,
        "axes.linewidth":.72*style["lineWidth"],"axes.edgecolor":INK,"axes.labelcolor":INK,
        "axes.spines.top":False,"axes.spines.right":False,"axes.axisbelow":True,
        "xtick.color":INK,"ytick.color":INK,"xtick.labelsize":size*.91,"ytick.labelsize":size*.91,
        "xtick.major.size":2.8,"ytick.major.size":2.8,"xtick.major.pad":2.6,"ytick.major.pad":2.6,
        "text.color":INK,"text.usetex":False,"text.parse_math":False,"pdf.fonttype":42,
        "svg.fonttype":"none","svg.hashsalt":"prism-bridge-250","figure.facecolor":"white",
        "savefig.facecolor":"white","savefig.transparent":False,"savefig.bbox":None
    })
    width,height,boxes=layout(panels,columns,style,req.get("heightMm"))
    fig=Figure(figsize=(width/MM,height/MM),dpi=PREVIEW)
    FigureCanvasAgg(fig)
    items=[]
    for idx,(panel,box) in enumerate(zip(panels,boxes)):
        x,y,w,h=box[:4]
        letter=chr(ord(style["letterStart"])+idx)
        labelled=style["lettering"] and len(panels)>1
        kind=panel["type"]
        title=panel.get("title","")
        report=dict(id=letter,title=title,type=kind,warnings=[])
        options=appearance(style,panel)
        heading=max(6.,size*.78) if labelled or title else 0.
        top=(y+h-1.)/height
        if labelled:
            txt=fig.text((x+.9)/width,top,letter,weight="bold",ha="left",va="top",fontsize=size*1.43,gid="panel-"+letter)
            txt._available=w*PREVIEW/MM
        if title:
            inset=1.4+(.96*size if labelled else 0)
            txt=fig.text((x+inset)/width,top-.36/height,title,ha="left",va="top",weight="bold",fontsize=size*1.08)
            txt._available=(w-inset-1)*PREVIEW/MM
        ax=fig.add_axes([0,0,1,1],label=letter)
        position(ax,box,[12,10,3,heading+3],width,height)
        try:
            if kind=="image":
                plot_image(ax,panel,report,w)
            else:
                if kind in ["dose","xy"]:
                    curves(ax,panel,options,report)
                else:
                    categorical(ax,panel,options,report)
                ax.set_xlabel(panel.get("xTitle","Dose ("+panel["unit"]+")" if kind=="dose" else ""))
                ax.set_ylabel(panel.get("yTitle",""))
                if options["grid"]:
                    ax.grid(axis="y",color="#D7DCDF",lw=.45)
                if options["tickRotation"]:
                    for txt in ax.get_xticklabels():
                        txt.set_rotation(options["tickRotation"])
                        txt.set_ha("right")
                        txt.set_rotation_mode("anchor")
        except Exception as e:
            raise ValueError("Panel "+letter+" — "+str(e)) from e
        items.append((ax,box,heading,options,report))
    measure(fig,items,width,height)
    return fig,dict(widthMm=width,heightMm=height,dpi=style["dpi"],columns=columns,
        font=font,panels=[it[-1] for it in items],versions={"matplotlib":mpl.__version__,"scipy":scipy.__version__,"numpy":np.__version__})


def export(fig,report,fmt):
    path=Path("figure."+fmt)
    dpi=report["dpi"]
    kw={"dpi":dpi}
    if fmt=="tiff":
        kw["pil_kwargs"]={"compression":"tiff_lzw"}
    fig.savefig(path,format=fmt,**kw)
    width,height=report["widthMm"],report["heightMm"]
    result={"verified":True}
    if fmt in ("png","tiff"):
        with Image.open(path) as im:
            im.load()
            require(im.format==fmt.upper() and abs(im.width-width/MM*dpi)<=1 and abs(im.height-height/MM*dpi)<=1,
                    "Raster size mismatch")
            resolution=im.info.get("dpi",(0,0))
            require(all(abs(d-dpi)<.1 for d in resolution),"Raster DPI mismatch")
            require(any(b>a for a,b in im.getextrema()[:3]),"Blank raster output")
            result.update(pixels=[im.width,im.height],dpi=dpi)
    elif fmt=="pdf":
        pdf=PdfReader(path,strict=True)
        require(len(pdf.pages)==1 and pdf.pages[0].get_contents() is not None and len(pdf.pages[0].get_contents().get_data())>0,"PDF page missing")
        box=pdf.pages[0].mediabox
        require(abs(float(box.width)*MM/72-width)<.01 and abs(float(box.height)*MM/72-height)<.01,"Invalid PDF page size")
        result.update(pages=1,widthMm=width,heightMm=height)
    elif fmt=="svg":
        svg=ET.parse(path).getroot()
        require(svg.tag.endswith("}svg") and all(abs(float(svg.attrib[k].removesuffix("pt"))*MM/72-v)<.01
                for k,v in (("width",width),("height",height))),"Invalid SVG page size")
        require(any(n.tag.endswith(("}path","}image")) for n in svg.iter()),"Missing SVG contents")
        result.update(textElements=sum(n.tag.endswith("}text") for n in svg.iter()),widthMm=width,heightMm=height)
    return result


def save_report(report,req):
    methods=["Prism Bridge 2.5.0 · Local SciPy and Matplotlib", "Data for numeric panels are stored in the corresponding Prism PZFX tables.",
        "Missing and excluded observations were omitted. Counts describe observations, not necessarily independent biological replicates.",
        "For XY and dose curves, n refers to observations per X. Fitting uses each usable observation with equal weight.",
        "SD uses n−1. SEM = SD / sqrt(n). Mean 95% CIs use Student's t. No error bar is drawn for a singleton.",
        "4PL fits Hill. 3PL fixes Hill at +1 or -1. Both use bottom + (top − bottom) / (1 + 10^(Hill × (log10(C50) − log10(x)))). Positive Hill indicates stimulation.",
        "Fit intervals are approximate, using the local Jacobian and a t interval in log space. Check review flags before reporting.",
        "Two-sided tests are only run on requested pairs. Paired tests use complete rows. Holm adjustment is within each panel.",
        "Supplied P values are displayed unchanged. Stars indicate P ≤ 0.05, 0.01, 0.001, 0.0001 in order. ns means P > 0.05.", ""]
    for panel in report["panels"]:
        methods.append(panel["id"]+"  "+panel["title"]+" · "+panel["type"])
        if "summary" in panel:
            methods.append(panel["summary"])
        if "error" in panel:
            methods.append("Error bars: "+panel["error"])
        for g in panel.get("groups",[]):
            methods.append(f"{g['name']} · n = {g['n']}, excluded = {g['excluded']}, missing = {g['missing']}")
            f=g.get("fit")
            if f:
                methods.append(f"{f['model'].upper()} · {f['metric']} = {f['estimate']:.6g} {f['unit']}, R² = {f['rSquared']:.5g} ({f['status']})")
        for pair in panel.get("comparisons",[]):
            methods.append(f"{pair['a']} vs {pair['b']} · {pair['method']} ({pair['adjustment']}) P = {pair['p']:.8g}")
        methods.extend("Review · "+w for w in panel["warnings"])
        methods.append("")
    Path("methods.txt").write_text("\n".join(methods),encoding="utf-8")
    Path("statistics.json").write_text(json.dumps(report,allow_nan=False,ensure_ascii=False,indent=2),encoding="utf-8")
    for p in report["panels"]:
        for g in p.get("groups",[]):
            if "points" in g:
                g["levels"]=len(g.pop("points"))
        for pair in p.get("comparisons",[]):
            pair.pop("pairedRows",None)


def main():
    warnings.filterwarnings("error",message=r"Glyph .* missing from font.*")
    warnings.filterwarnings("error",category=RuntimeWarning)
    req=json.load(sys.stdin)
    fig,report=prepare(req)
    report["exports"]={fmt:export(fig,report,fmt) for fmt in req["formats"]}
    report["verified"]=True
    save_report(report,req)
    print(json.dumps(report,allow_nan=False,ensure_ascii=False))


if __name__=="__main__":
    try:
        main()
    except Exception as exc:
        print(str(exc),file=sys.stderr)
        sys.exit(1)
