const express = require('express');
const rateLimit = require('express-rate-limit');
const { renderTile, listAvailability, loadGrid, ensureGrid, pointSeries, LAYERS } = require('../services/weatherGridService');
const { authenticate } = require('../middlewares/auth.middleware');

const router = express.Router();

// Tiles are fetched in bursts by the map; they get their own cap instead of the global one.
router.use(rateLimit({
  windowMs: 60 * 1000,
  max: 3000,
  standardHeaders: true,
  legacyHeaders: false,
  validate: { trustProxy: false },
}));

const TIMESTAMP_RE = /^\d{4}-\d{2}-\d{2}T(00|03|06|09|12|15|18|21):00:00Z$/;
const MAX_TILE_ZOOM = 19;

router.get('/availability', async (req, res) => {
  const g = await ensureGrid();
  res.json({
    layers: LAYERS,
    cadenceHours: 3,
    grid: g ? {
      resolutionDeg: g.step, cells: g.cells, lat0: g.lat0, lon0: g.lon0, nLat: g.nLat, nLon: g.nLon,
    } : null,
    ...(await listAvailability()),
  });
});

// GET /api/weather-tiles/point?lat=-6.1&lon=106.8&from=2026-05-01T00:00:00Z&to=2026-06-01T00:00:00Z  (login required)
router.get('/point', authenticate, async (req, res) => {
  const lat = Number(req.query.lat);
  const lon = Number(req.query.lon);
  const from = new Date(req.query.from);
  const to = new Date(req.query.to);
  if (![lat, lon].every(Number.isFinite) || Number.isNaN(from.getTime()) || Number.isNaN(to.getTime()) || to < from) {
    return res.status(400).json({ message: 'lat, lon, from and to (ISO) are required.' });
  }
  if (to - from > 400 * 86400000) return res.status(400).json({ message: 'Range is limited to 400 days.' });
  const result = await pointSeries(lat, lon, from, to);
  if (!result) return res.status(404).json({ message: 'No sea grid cell near this location.' });
  return res.json(result);
});

// Standalone viewer to inspect the grid and tiles without the frontend.
router.get('/preview', (req, res) => {
  res.set('Content-Security-Policy', "default-src 'self'; script-src 'unsafe-inline' https://unpkg.com; style-src 'unsafe-inline' https://unpkg.com; img-src 'self' data: https://*.tile.openstreetmap.org https://unpkg.com; connect-src 'self'");
  res.type('html').send(PREVIEW_HTML);
});

const PREVIEW_HTML = `<!doctype html><html><head><meta charset="utf-8"><title>Weather grid preview</title>
<link rel="stylesheet" href="https://unpkg.com/leaflet@1.9.4/dist/leaflet.css">
<style>html,body{margin:0;height:100%;font:13px sans-serif}#map{height:100%}
#ui{position:absolute;z-index:1000;top:10px;right:10px;background:#fffd;padding:8px 10px;border-radius:6px;width:250px}
#ui *{display:block;width:100%;margin:3px 0;box-sizing:border-box}#ui label{display:inline;width:auto}</style></head>
<body><div id="map"></div><div id="ui">
<select id="layer"><option>wave</option><option>wind</option><option>current</option><option>precip</option></select>
<input id="ts" type="datetime-local" step="10800"><span id="info"></span>
<input id="op" type="range" min="0.1" max="1" step="0.05" value="0.8">
<div><input type="checkbox" id="gl" style="display:inline;width:auto" checked> <label for="gl">Grid cell outline (zoom 7+)</label></div>
</div>
<script src="https://unpkg.com/leaflet@1.9.4/dist/leaflet.js"></script>
<script>
const map=L.map('map').setView([8,115],4);
L.tileLayer('https://{s}.tile.openstreetmap.org/{z}/{x}/{y}.png',{attribution:'© OpenStreetMap'}).addTo(map);
const $=id=>document.getElementById(id);let wx=null,G=null;
const iso=v=>v.length===16?v+':00Z':v;
function load(){
  if(wx)map.removeLayer(wx);
  const t=$('ts').value;if(!t)return;
  const s=new Date(t+':00Z').toISOString().replace('.000Z','Z');
  wx=L.tileLayer('/api/weather-tiles/'+$('layer').value+'/'+s+'/{z}/{x}/{y}.png',{opacity:+$('op').value,maxZoom:${MAX_TILE_ZOOM},maxNativeZoom:12}).addTo(map);
  wx.on('tileerror',()=>$('info').textContent='no data for '+s+' (UTC)');
  wx.on('load',()=>{});
}
['layer','ts'].forEach(i=>$(i).onchange=load);
$('op').oninput=()=>wx&&wx.setOpacity(+$('op').value);
const grid=L.GridLayer.extend({createTile(c){
  const el=document.createElement('canvas');el.width=el.height=256;
  if(!G||c.z<7||!$('gl').checked)return el;
  const ctx=el.getContext('2d');ctx.strokeStyle='#0008';ctx.lineWidth=1;
  const n=256*2**c.z,px=lon=>(lon+180)/360*n,
  py=lat=>(1-Math.log(Math.tan(lat*Math.PI/180)+1/Math.cos(lat*Math.PI/180))/Math.PI)/2*n;
  const x0=c.x*256,y0=c.y*256,w=(x0/n)*360-180,e=((x0+256)/n)*360-180;
  const i0=Math.max(0,Math.floor((w-G.lon0)/G.resolutionDeg)),i1=Math.min(G.nLon,Math.ceil((e-G.lon0)/G.resolutionDeg));
  for(let i=i0;i<=i1;i++){const x=px(G.lon0+i*G.resolutionDeg)-x0;ctx.beginPath();ctx.moveTo(x,0);ctx.lineTo(x,256);ctx.stroke();}
  for(let j=0;j<=G.nLat;j++){const y=py(G.lat0+j*G.resolutionDeg)-y0;if(y<0||y>256)continue;ctx.beginPath();ctx.moveTo(0,y);ctx.lineTo(256,y);ctx.stroke();}
  return el;}});
const gl=new grid({zIndex:500}).addTo(map);$('gl').onchange=()=>gl.redraw();
fetch('/api/weather-tiles/availability').then(r=>r.json()).then(a=>{
  G=a.grid;gl.redraw();
  const h=a.history,f=a.forecast;
  const south=G.lat0,north=G.lat0+(G.nLat-1)*G.resolutionDeg,west=G.lon0,east=G.lon0+(G.nLon-1)*G.resolutionDeg;
  L.rectangle([[south,west],[north,east]],{color:'#d33',weight:1,fill:false,interactive:false}).addTo(map);
  map.fitBounds([[south,west],[north,east]]);
  $('info').textContent='grid '+G.resolutionDeg+'° ('+G.cells+' sea cells, lat '+south.toFixed(1)+'..'+north.toFixed(1)+', lon '+west.toFixed(1)+'..'+east.toFixed(1)+') | history '+(h?h.from.slice(0,10)+'→'+h.to.slice(0,10):'-')+' | forecast '+(f?f.from.slice(0,10)+'→'+f.to.slice(0,10):'-');
  $('ts').value=new URLSearchParams(location.search).get('ts')||(h?h.to.slice(0,16):'2026-05-21T12:00');load();
});
</script></body></html>`;

// GET /api/weather-tiles/:layer/:timestamp/:z/:x/:y.png   timestamp = 2026-05-21T21:00:00Z
router.get('/:layer/:timestamp/:z/:x/:y.png', async (req, res) => {
  const { layer, timestamp } = req.params;
  const z = Number(req.params.z);
  const x = Number(req.params.x);
  const y = Number(req.params.y);
  const limit = 2 ** z;
  if (!LAYERS.includes(layer) || !TIMESTAMP_RE.test(timestamp)
    || !Number.isInteger(z) || z < 0 || z > MAX_TILE_ZOOM
    || !Number.isInteger(x) || !Number.isInteger(y) || x < 0 || y < 0 || x >= limit || y >= limit) {
    return res.status(400).json({ message: 'Invalid tile request.' });
  }
  const result = await renderTile(layer, timestamp, z, x, y);
  if (result.error === 'timestamp_unavailable') return res.status(404).json({ message: 'No data for this timestamp.' });
  if (result.error) return res.status(503).json({ message: 'Weather grid is not available.' });
  res.set({ 'Content-Type': 'image/png', 'Cache-Control': 'public, max-age=3600' });
  return res.send(result.png);
});

module.exports = router;
