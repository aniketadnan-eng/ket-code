"""Render assets/ket-cat.svg and compare with the reference; writes debug PNGs to the given dir."""
import asyncio, sys, json, io, numpy as np, cv2
from PIL import Image
from playwright.async_api import async_playwright
out=sys.argv[1]
svg=open("assets/ket-cat.svg").read()
d=json.load(open("assets/cat-parts.json"))
cols={"tail":"#e66","armL":"#6e6","armR":"#6ae","footL":"#ee6","footR":"#e6e","body":"#567"}
dbg='<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 730 590" width=730 height=590>'+"".join(f'<path d="{d["parts"][k]}" fill="{c}" fill-opacity=".75"/>' for k,c in cols.items())+'</svg>'
async def shot(markup):
    async with async_playwright() as p:
        b=await p.chromium.launch(executable_path="/usr/bin/google-chrome",args=["--no-sandbox"])
        pg=await b.new_page(viewport={"width":730,"height":590})
        await pg.set_content(f'<body style="margin:0;background:#0b0f18">{markup}</body>')
        png=await pg.screenshot(); await b.close(); return png
mine=np.array(Image.open(io.BytesIO(asyncio.run(shot(svg.replace("<svg ","<svg width=730 height=590 ",1))))).convert("RGB")).astype(np.float32)
dbgimg=np.array(Image.open(io.BytesIO(asyncio.run(shot(dbg)))).convert("RGB"))
ref=np.array(Image.open("assets/ket-cat-reference.jpg").convert("RGB")).astype(np.float32)[240:830,190:920]
m1=mine[:,:,2]>62; m2=cv2.GaussianBlur(ref[:,:,2],(0,0),1.2)>62
print("silhouette IoU",round(float((m1&m2).sum()/(m1|m2).sum()),4))
Image.fromarray(np.concatenate([ref,mine,dbgimg.astype(np.float32)],axis=1).astype(np.uint8)).save(out+"/trace_compare.png")
