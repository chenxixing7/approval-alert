/**
 * Host half of the reminder bundle: a topmost Liquid Glass banner.
 *
 * Observes the Host approval and user-question waterfalls. On Windows it shows
 * a frameless always-on-top banner that drops in from the top of the screen,
 * plays a doubled chime, and flashes the DeepSeek Harness taskbar button. The
 * banner stays until the user decides: clicking Allow answers the approval,
 * focusing DSH defers to the panel, and a panel answer closes the banner.
 *
 * The glass material is a Liquid Glass study: the screen behind the banner is
 * captured (and re-captured a few times a second), optionally softened, saturation-lifted
 * and tinted per background luminance. The curved bevel also reflects light.
 *
 * Every listener delegates with `next()`, so the normal panels keep working.
 * Reminders are recorded in %TEMP%\approval-alert-host.log.
 */
import { spawn } from 'node:child_process'
import { createHash } from 'node:crypto'
import { appendFileSync, mkdirSync, renameSync, readdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { homedir, tmpdir } from 'node:os'
import { join } from 'node:path'

const LOG_FILE = join(tmpdir(), 'approval-alert-host.log')
const FILE_PREFIX = 'approval-alert-'
const LOG_FILE_NAME = 'approval-alert-host.log'
/** Two prompts in quick succession share one sound instead of stacking chimes. */
const THROTTLE_MS = 1500
const MAX_BANNERS = 3
const BANNER_WIDTH_DIP = 760
const BANNER_HEIGHT_DIP = 118
/** Transparent air around the card so its drop shadow is not clipped. */
const BANNER_MARGIN_DIP = 64
const BANNER_TOP_DIP = 28
const BANNER_GAP_DIP = 12
/**
 * Glass blur strength: the backdrop is downscaled by this factor and scaled
 * back up. Smaller keeps the background readable, larger is foggier.
 */
const GLASS_BLUR_FACTOR = Math.min(24, Math.max(1, Number(process.env.APPROVAL_ALERT_BLUR ?? 1) || 1))
/** Backdrop saturation. Below 1 the glass is neutral/colorless, above 1 it is tinted. */
const GLASS_SATURATION = Math.min(2, Math.max(0, Number(process.env.APPROVAL_ALERT_SATURATION ?? 1.04)))
/** Curved-glass refraction: bevel width in DIP, edge lens strength, dome bend, dispersion. */
const GLASS_BEVEL_DIP = 16
const GLASS_LENS = 4.3
const GLASS_DOME = 0.0
const GLASS_DISPERSION = 6.5

/**
 * Curved-glass refraction pass, compiled once into
 * %TEMP%\approval-alert-glass-lens-<source hash>.dll and then loaded by each
 * banner process. Kept as C# because a per-pixel lens distortion over ~200k
 * pixels is far too slow in PowerShell itself.
 */
const GLASS_LENS_CSHARP = String.raw`using System;
using System.Drawing;
using System.Drawing.Imaging;
using System.Runtime.InteropServices;

public static class GlassLens {
  static double Sdf(double x, double y, double cx, double cy, double limitX, double limitY, double radius) {
    double qx = Math.Abs(x - cx) - limitX;
    double qy = Math.Abs(y - cy) - limitY;
    double ox = Math.Max(qx, 0.0);
    double oy = Math.Max(qy, 0.0);
    return Math.Sqrt(ox * ox + oy * oy) + Math.Min(Math.Max(qx, qy), 0.0) - radius;
  }

  // Raised lens profile inspired by prism_ui cae9a435. Distances in DIP.
  static double Ease(double x) {
    x=Math.Max(0,Math.Min(1,x));
    return x*x*(3-2*x);
  }
  static void Sample(byte[] pixels, int stride, int width, int height, double x, double y, out double r, out double g, out double b) {
    if (x < 0.0) x = 0.0;
    if (y < 0.0) y = 0.0;
    if (x > width - 1.001) x = width - 1.001;
    if (y > height - 1.001) y = height - 1.001;
    int x0 = (int)x;
    int y0 = (int)y;
    int x1 = x0 + 1 < width ? x0 + 1 : width - 1;
    int y1 = y0 + 1 < height ? y0 + 1 : height - 1;
    double fx = x - x0;
    double fy = y - y0;
    int i00 = y0 * stride + x0 * 4;
    int i10 = y0 * stride + x1 * 4;
    int i01 = y1 * stride + x0 * 4;
    int i11 = y1 * stride + x1 * 4;
    double w00 = (1.0 - fx) * (1.0 - fy);
    double w10 = fx * (1.0 - fy);
    double w01 = (1.0 - fx) * fy;
    double w11 = fx * fy;
    b = pixels[i00] * w00 + pixels[i10] * w10 + pixels[i01] * w01 + pixels[i11] * w11;
    g = pixels[i00 + 1] * w00 + pixels[i10 + 1] * w10 + pixels[i01 + 1] * w01 + pixels[i11 + 1] * w11;
    r = pixels[i00 + 2] * w00 + pixels[i10 + 2] * w10 + pixels[i01 + 2] * w01 + pixels[i11 + 2] * w11;
  }

  // tan(incident - transmitted) from Snell's law.
  static double Travel(double slope, double ior) {
    double k = Math.Sqrt(ior * ior + (ior * ior - 1) * slope * slope);
    return slope * (k - 1) / (k + slope * slope);
  }

  static byte Clamp(double value) {
    if (value < 0.0) return 0;
    if (value > 255.0) return 255;
    return (byte)value;
  }

  /**
   * CPU lens pass: reads a BGRA pixel buffer and writes the refracted glass
   * frame into the target buffer (same stride). Buffer-to-buffer on purpose:
   * no GDI+ bitmaps, no HBITMAP handles, no per-frame allocations.
   */
  public static void RenderTo(byte[] pixels, int stride, int width, int height, double saturation, double brighten, double lens, double dome, double bevel, double radius, double dispersion, bool raised, byte[] target) {
    int pad = (stride / 4 - width) / 2;
    double centerX = width * 0.5;
    double centerY = height * 0.5;
    double limitX = width * 0.5 - radius;
    double limitY = height * 0.5 - radius;
    double safeBevel = Math.Max(1.0, bevel);
    double lift = brighten * 255.0;
    const double sdfEdge = 0.75;

    for (int y = 0; y < height; y++) {
      int row = (y + pad) * stride + pad * 4;
      double py = y + 0.5;
      for (int x = 0; x < width; x++) {
        double px = x + 0.5;
        int index = row + x * 4;
        double inside = -Sdf(px, py, centerX, centerY, limitX, limitY, radius);
        double t = inside / safeBevel;
        if (t < 0.0) t = 0.0;
        if (t > 1.0) t = 1.0;
        double falloff = 1.0 - t;
        falloff = falloff * falloff;
        double slope = 2.4 * falloff;
        double scale = safeBevel/16;
        double d = Math.Max(0,inside/scale);
        double thickness = lens * safeBevel;
        double bevelOffset = raised
          ? scale*lens*Ease(d/5.5)*(1-Ease((d-5.5)/(height*0.5/scale-5.5)))
          : thickness * Travel(slope, 1.49);
        double nx = 0.0;
        double ny = 0.0;
        if ((raised && d < 10) || bevelOffset > 0.001) {
          double gx = Sdf(px + sdfEdge, py, centerX, centerY, limitX, limitY, radius) - Sdf(px - sdfEdge, py, centerX, centerY, limitX, limitY, radius);
          double gy = Sdf(px, py + sdfEdge, centerX, centerY, limitX, limitY, radius) - Sdf(px, py - sdfEdge, centerX, centerY, limitX, limitY, radius);
          double length = Math.Sqrt(gx * gx + gy * gy);
          if (length > 1e-6) {
            nx = gx / length;
            ny = gy / length;
          }
        }
        double ux = (px - centerX) / (width * 0.5);
        // Mild magnification across the face, with most curvature at the lip.
        double domeX = dome * (px - centerX);
        double domeY = dome * (py - centerY);
        double baseX = x - domeX + nx * bevelOffset;
        double baseY = y - domeY + ny * bevelOffset;
        double red, green, blue;
        Sample(pixels, stride, width+2*pad, height+2*pad, pad+baseX, pad+baseY, out red, out green, out blue);
        if (dispersion > 0 && (raised ? d < 10 : bevelOffset > 0.001)) {
          double r = raised
            ? scale*dispersion*(0.30+0.20*Math.Abs(ny)*Math.Max(0,1-d/7))*(1-Ease((d-7)/3))
            : thickness * Travel(slope, 1.49 - dispersion) - bevelOffset;
          double b = raised ? -r : thickness * Travel(slope, 1.49 + dispersion) - bevelOffset;
          double splitX = raised ? ny : nx;
          double splitY = raised ? nx : ny;
          double unusedA, unusedB;
          Sample(pixels, stride, width+2*pad, height+2*pad, pad+baseX + splitX*r, pad+baseY + splitY*r, out red, out unusedA, out unusedB);
          Sample(pixels, stride, width+2*pad, height+2*pad, pad+baseX + splitX*b, pad+baseY + splitY*b, out unusedA, out unusedB, out blue);
        }
        double luma = 0.2126 * red + 0.7152 * green + 0.0722 * blue;
        red = luma + (red - luma) * saturation + lift;
        green = luma + (green - luma) * saturation + lift;
        blue = luma + (blue - luma) * saturation + lift;
        double grazing = 1 - 1 / Math.Sqrt(1 + slope * slope);
        double fresnel = 0.039 + 0.961 * grazing * grazing * grazing * grazing * grazing;
        double key = -0.54 * nx - 0.84 * ny;
        double rim = Math.Max(0, 1 - t / 0.17);
        double peak = Math.Max(0, 1 - Math.Abs(ux + 0.56*key) * 1.35);
        double sparkle = key*key*(0.25 + 0.75*peak*peak);
        double highlight = fresnel * falloff + rim*rim*(0.15+0.78*sparkle);
        // Approximate an internal reflection with a reversed strip of the scene.
        if (t < 0.62) {
          double rr, gg, bb;
          double reach = safeBevel*(1.32-2*t);
          Sample(pixels,stride,width+2*pad,height+2*pad,pad+x-nx*reach,pad+y-ny*reach,out rr,out gg,out bb);
          double bounce = (1-t/0.62)*(0.075+0.13*peak);
          red += (rr-red)*bounce;
          green += (gg-green)*bounce;
          blue += (bb-blue)*bounce;
        }
        target[index] = Clamp(blue * (1.0 - highlight) + 255.0 * highlight);
        target[index + 1] = Clamp(green * (1.0 - highlight) + 255.0 * highlight);
        target[index + 2] = Clamp(red * (1.0 - highlight) + 255.0 * highlight);
        target[index + 3] = 255;
      }
    }
  }

  /** Sparse FNV-1a hash of a BGRA frame: detects whether the backdrop changed. */
  public static long Hash(byte[] pixels, int stride, int width, int height, int step) {
    ulong hash = 1469598103934665603UL;
    for (int y = 0; y < height; y += step) {
      int row = y * stride;
      for (int x = 0; x < width; x += step) {
        int i = row + x * 4;
        // The low two bits are masked: DWM dithering can flip them without any
        // visible change, and exact matching would defeat the skip.
        hash ^= (byte)(pixels[i] & 0xFC);
        hash *= 1099511628211UL;
        hash ^= (byte)(pixels[i + 1] & 0xFC);
        hash *= 1099511628211UL;
        hash ^= (byte)(pixels[i + 2] & 0xFC);
        hash *= 1099511628211UL;
      }
    }
    return (long)hash;
  }

  // prism_ui LiquidGlassStyle.pill (cae9a435), ultra profile. Blur a
  // reduced copy, keeping the original pixels for the clear component.
  static byte[] haze, scratch;
  static double[] kernel;
  static double lastSigma;
  static void BlurAxis(byte[] src, byte[] dst, int width, int height, bool horizontal) {
    int radius = kernel.Length/2;
    int step = horizontal ? 4 : width*4;
    for (int y=0; y<height; y++) {
      for (int x=0; x<width; x++) {
        int i = (y*width+x)*4;
        int pos = horizontal ? x : y;
        int end = (horizontal ? width : height)-1-pos;
        double r=0, g=0, b=0;
        for (int k=-radius; k<=radius; k++) {
          int j = i + Math.Max(-pos,Math.Min(end,k))*step;
          double weight = kernel[k+radius];
          b += src[j]*weight;
          g += src[j+1]*weight;
          r += src[j+2]*weight;
        }
        dst[i]=Clamp(b+0.5);
        dst[i+1]=Clamp(g+0.5);
        dst[i+2]=Clamp(r+0.5);
        dst[i+3]=255;
      }
    }
  }

  public static void BlendPill(byte[] frame, byte[] small, int w, int h, int sw, int sh,
      int pad, double scale, bool light, bool standard) {
    double clearShare = standard ? 0 : 0.28;
    double sigma = 15.6*scale*sw/w;
    if (kernel == null || lastSigma != sigma) {
      int radius = (int)Math.Ceiling(3*sigma);
      kernel = new double[2*radius+1];
      double sum = 0;
      for (int k=-radius; k<=radius; ++k) {
        kernel[k+radius] = Math.Exp(-0.5*k*k/(sigma*sigma));
        sum += kernel[k+radius];
      }
      for (int k=0; k<kernel.Length; ++k) kernel[k] /= sum;
      lastSigma = sigma;
    }
    if (haze == null || haze.Length != sw*sh*4) {
      haze = new byte[sw*sh*4];
      scratch = new byte[haze.Length];
    }
    BlurAxis(small,scratch,sw,sh,true);
    BlurAxis(scratch,haze,sw,sh,false);
    double behind = 0;
    for (int k=0; k<5; k++) {
      double fx = k==0 ? 0.5 : (k%2==1 ? 0.2 : 0.8);
      double fy = k==0 ? 0.5 : (k<=2 ? 0.3 : 0.7);
      double r,g,b;
      Sample(haze,sw*4,sw,sh,(pad+fx*(w-2*pad))*sw/w-0.5,
        (pad+fy*(h-2*pad))*sh/h-0.5,out r,out g,out b);
      behind += (0.2126*r+0.7152*g+0.0722*b)/5;
    }
    double tint = light ? 244 : 26;
    double contrast = (light ? tint-behind : behind-tint)/255;
    double clash = Math.Max(0,Math.Min(1,(contrast-0.3)/0.5));
    double cover = light ? 147.0/255 : 0.48;
    cover += (1-cover)*0.4*clash;
    double saturation = light ? 2.1 : 1.925;
    for (int y=0; y<h; y++) {
      for (int x=0; x<w; x++) {
        double r,g,b;
        Sample(haze,sw*4,sw,sh,(x+0.5)*sw/w-0.5,(y+0.5)*sh/h-0.5,out r,out g,out b);
        int i = (y*w+x)*4;
        b = clearShare*frame[i]+(1-clearShare)*b;
        g = clearShare*frame[i+1]+(1-clearShare)*g;
        r = clearShare*frame[i+2]+(1-clearShare)*r;
        double grey = 0.2126*r+0.7152*g+0.0722*b;
        double baseColor = tint*cover + grey*(1-saturation)*(1-cover);
        double gain = saturation*(1-cover);
        frame[i]=Clamp(baseColor+b*gain+0.5);
        frame[i+1]=Clamp(baseColor+g*gain+0.5);
        frame[i+2]=Clamp(baseColor+r*gain+0.5);
        frame[i+3]=255;
      }
    }
  }


  public static void RenderPill(byte[] frame, int stride, int w, int h, double radius,
      double bevel, double reach, bool light, byte[] output) {
    int pad = (stride/4-w)/2;
    for (int y=0; y<h; ++y) {
      double py = y+0.5-h*0.5;
      double qy = Math.Abs(py)-h*0.5+radius;
      for (int x=0; x<w; ++x) {
        double px = x+0.5-w*0.5;
        double qx = Math.Abs(px)-w*0.5+radius;
        double ox = Math.Max(qx,0), oy = Math.Max(qy,0);
        double len = Math.Sqrt(ox*ox+oy*oy);
        double inset = Math.Max(0,radius-len-Math.Min(0,Math.Max(qx,qy)));
        double u = Math.Max(0,1-inset/bevel);
        double shift = reach*(1-Math.Sqrt(Math.Max(0,1-u*u)));
        double nx = len>0 ? ox/len : (qx>qy ? 1 : 0);
        double ny = len>0 ? oy/len : (qx>qy ? 0 : 1);
        double r,g,b;
        Sample(frame,stride,w+2*pad,h+2*pad,pad+x-Math.Sign(px)*nx*shift,
          pad+y-Math.Sign(py)*ny*shift,out r,out g,out b);
        int i=(y+pad)*stride+(x+pad)*4;
        double band = Math.Max(0,1-Math.Max(0,inset*20/bevel-0.67)/1.3);
        double shine = (light ? 0.6 : 0.35)*ny*ny*band;
        r += (255-r)*shine;
        g += (255-g)*shine;
        b += (255-b)*shine;
        output[i]=Clamp(b);
        output[i+1]=Clamp(g);
        output[i+2]=Clamp(r);
        output[i+3]=255;
      }
    }
  }

  // Feather contrast protection around foreground content only.
  public static void Protect(byte[] data, int stride, int w, int h, double left, double right, double buttons, bool light) {
    // GDI screen copies do not guarantee a valid alpha channel, including the guard band.
    for (int i=3; i<data.Length; i+=4) data[i]=255;
    // Refraction samples past the card. Continue the mask through both side gutters.
    int pad=(stride/4-w)/2;
    double target = light ? 250 : 16;
    for (int y=0; y<h; ++y) {
      double dy = Math.Abs((y+0.5)/h-0.5);

      for (int x=-pad; x<w+pad; ++x) {
        double dist = Math.Min(Math.Max(left-x,x-right),buttons-x);
        double dx = Math.Max(0,dist/h);
        double a = Math.Max(0,Math.Min(1,(0.46-Math.Sqrt(dx*dx+dy*dy))/0.29));
        if (a<=0) continue;
        int i=(y+pad)*stride+(x+pad)*4;
        double lum=(data[i]*0.0722+data[i+1]*0.7152+data[i+2]*0.2126)/255;
        double risk = light ? 1-lum : lum;
        double mix=a*a*(3-2*a)*(0.21+0.61*risk);
        for (int c=i;c<i+3;++c) data[c]=(byte)(data[c]+(target-data[c])*mix+0.5);
      }
    }
  }

  /** Average luminance of a BGRA frame from a sparse grid (theme detection). */
  public static double AverageLuminance(byte[] pixels, int stride, int width, int height, int step) {
    int pad=(stride/4-width)/2;
    double sum = 0.0;
    int count = 0;
    for (int y = 0; y < height; y += step) {
      int row = (y+pad)*stride+pad*4;
      for (int x = 0; x < width; x += step) {
        int i = row + x * 4;
        sum += 0.0722 * pixels[i] + 0.7152 * pixels[i + 1] + 0.2126 * pixels[i + 2];
        count++;
      }
    }
    return count == 0 ? 0.0 : sum / count;
  }
}
`
/** Content hash keeps the compiled-lens cache in lockstep with the C# above. */
const GLASS_LENS_HASH = createHash('sha1').update(GLASS_LENS_CSHARP).digest('hex').slice(0, 12)
/** Compiled lens assembly cache; the banner loads it instead of recompiling. */
const GLASS_LENS_DLL = `approval-alert-glass-lens-${GLASS_LENS_HASH}.dll`
/**
 * Glass material: `snapshot` captures the screen behind the card and refracts
 * that bitmap (curved, refreshed a few times a second); `clear` paints a
 * semi-transparent pane and lets the live desktop show through untouched.
 * Override with APPROVAL_ALERT_GLASS=clear|snapshot.
 */
const GLASS_STYLE = process.env.APPROVAL_ALERT_GLASS === 'clear' ? 'clear' : 'snapshot'
/** Re-capture the screen behind the banner a few times a second (APPROVAL_ALERT_LIVE=off to disable). */
const GLASS_LIVE = process.env.APPROVAL_ALERT_LIVE !== 'off'
const styles = new Set(['snapshot', 'flclash', 'pill', 'pill-standard', 'clear'])
const settingsDir = join(process.env.APPDATA || homedir(), 'DSH', 'approval-alert')
const preference = join(settingsDir, 'render-style.txt')

function readGlassStyle() {
  for (const file of [preference, join(tmpdir(), 'approval-alert-glass.txt')]) {
    try {
      const value = readFileSync(file, 'utf8').trim().toLowerCase()
      if (styles.has(value)) return value
    } catch {
      // Fall back to the previous menu preference or environment default.
    }
  }
  return GLASS_STYLE
}

async function renderSettings(request) {
  if (request.method === 'POST') {
    if (request.headers.get('content-type')?.split(';')[0] !== 'application/json') {
      return new Response(null, { status: 415 })
    }
    const body = await request.json().catch(() => null)
    if (!styles.has(body?.style)) return new Response(null, { status: 400 })
    const staging = preference + '.' + process.pid + '.tmp'
    try {
      mkdirSync(settingsDir, { recursive: true })
      writeFileSync(staging, body.style, 'utf8')
      renameSync(staging, preference)
    } catch {
      return new Response(null, { status: 500 })
    }
  }
  return Response.json({ style: readGlassStyle() }, { headers: { 'cache-control': 'no-store' } })
}

/** Compile the lens assembly once, in the background, so the first banner is fast. */
let lensWarmed = false
function warmGlassLens() {
  if (lensWarmed) return
  lensWarmed = true
  const scriptFile = join(tmpdir(), `${FILE_PREFIX}lens-warmup.ps1`)
  try {
    writeFileSync(scriptFile, `$ErrorActionPreference = 'Stop'
$lensDllPath = Join-Path $env:TEMP '${GLASS_LENS_DLL}'
if (Test-Path -LiteralPath $lensDllPath) { exit 0 }
Add-Type -TypeDefinition @'
${GLASS_LENS_CSHARP}
'@ -ReferencedAssemblies System.Drawing -OutputAssembly $lensDllPath
Remove-Item -LiteralPath $MyInvocation.MyCommand.Path -ErrorAction SilentlyContinue
`, 'ascii')
  } catch (error) {
    log(`lens warmup write failed: ${error.message}`)
    return
  }
  try {
    const child = spawn('powershell.exe', [
      '-NoProfile',
      '-NonInteractive',
      '-WindowStyle',
      'Hidden',
      '-ExecutionPolicy',
      'Bypass',
      '-File',
      scriptFile,
    ], { windowsHide: true, stdio: 'ignore' })
    child.on('error', (error) => log(`lens warmup error: ${error.message}`))
    child.on('exit', () => {
      try {
        rmSync(scriptFile, { force: true })
      } catch {
        /* ignore */
      }
    })
  } catch (error) {
    log(`lens warmup spawn failed: ${error.message}`)
  }
}

let lastSoundAt = 0
let bannerSeq = 0
const activeBanners = new Map()
/** Drop-in duration; overridable for visual tests. */
const SLIDE_MS = Math.max(120, Number(process.env.APPROVAL_ALERT_SLIDE_MS ?? 360) || 360)
/** Force one glass variant for visual tests: `light` or `dark`. */
const FORCED_THEME = process.env.APPROVAL_ALERT_FORCE_THEME === 'light' || process.env.APPROVAL_ALERT_FORCE_THEME === 'dark'
  ? process.env.APPROVAL_ALERT_FORCE_THEME
  : ''

/** Best-effort reminder log used to verify that the reminder fired. */
function log(text) {
  try {
    appendFileSync(LOG_FILE, `${new Date().toISOString()} ${text}\r\n`)
  } catch {
    /* logging must never break the waterfall */
  }
}

/** Encode dynamic copy so the generated PowerShell file stays pure ASCII. */
function base64(value) {
  return Buffer.from(String(value ?? ''), 'utf8').toString('base64')
}

/** Remove leftover scripts and decision files from an earlier crash. */
function cleanupStaleFiles() {
  try {
    for (const name of readdirSync(tmpdir())) {
      if (!name.startsWith(FILE_PREFIX) || name === LOG_FILE_NAME) continue
      // Old lens builds are dead weight once the C# hash changes.
      const staleLens = name.startsWith('approval-alert-glass-lens') && name.endsWith('.dll') && name !== GLASS_LENS_DLL
      if (!staleLens && !name.endsWith('.ps1') && !name.endsWith('.decision') && !name.endsWith('.close')) continue
      rmSync(join(tmpdir(), name), { force: true })
    }
  } catch {
    /* housekeeping is best effort */
  }
}

/**
 * PowerShell body: a Liquid Glass WPF banner with a drop-in animation, doubled
 * sound, optional taskbar flash, and file-based decision reporting.
 * The whole file is ASCII; every localized string and path arrives base64-encoded.
 */
function bannerScript(options) {
  const style = options.style ?? readGlassStyle()
  const raised = style === 'flclash'
  const pill = style === 'pill' || style === 'pill-standard'
  let gpuBridge = '', gpuShader = ''
  try {
    gpuBridge = readFileSync(new URL('./GlassGpuBridge.cs', import.meta.url), 'utf8')
    gpuShader = readFileSync(new URL(pill ? './lens-pill.hlsl' : raised ? './lens.hlsl' : './lens-classic.hlsl', import.meta.url), 'utf8')
  } catch (error) {
    log('GPU assets unavailable: ' + error.message)
  }
  const {
    kind, title, detail, labels, top, width, height, slideMs, playSound, decisionPath, closePath,
    variant = 'reminder', flash = true, closeOnFocus = false, onlyIfUnfocused = false, dismissOnClick = false, live = true,
  } = options
  const soundBlock = playSound
    ? `$wav = Join-Path $env:SystemRoot 'Media\\Windows Notify System Generic.wav'
try {
  $script:soundPlayer = New-Object System.Media.SoundPlayer $wav
  $script:soundPlayer.Play()
  Write-Note 'sound started 1/2'
} catch {
  Write-Note ('sound failed: ' + $_.Exception.Message)
  try { [System.Media.SystemSounds]::Exclamation.Play() } catch {}
}`
    : `Write-Note 'sound skipped (throttled)'`
  const flashBlock = flash
    ? `    $flashInfo = New-Object ReminderNative+FLASHWINFO
    $flashInfo.cbSize = [System.Runtime.InteropServices.Marshal]::SizeOf($flashInfo)
    $flashInfo.hwnd = $dsh.MainWindowHandle
    $flashInfo.flags = 15
    $flashInfo.count = 8
    [ReminderNative]::FlashWindowEx([ref]$flashInfo) | Out-Null
    Write-Note 'taskbar flashing'`
    : `    Write-Note 'taskbar flash skipped'`

  return `$ErrorActionPreference = 'Stop'
function Decode([string]$value) { [System.Text.Encoding]::UTF8.GetString([System.Convert]::FromBase64String($value)) }
$logPath = Decode('${base64(LOG_FILE)}')
function Write-Note([string]$text) {
  try { Add-Content -LiteralPath $logPath -Value ((Get-Date).ToString('o') + ' ' + $text) } catch {}
}
$title = Decode('${base64(title)}')
$detail = Decode('${base64(detail)}')
$kind = Decode('${base64(kind)}')
$variant = Decode('${base64(variant)}')
$glassStyle = Decode('${base64(style)}')
$liveRefresh = ${live ? '$true' : '$false'}
$iconComplete = Decode('${base64('✓')}')
$labelAllow = Decode('${base64(labels.allow)}')
$labelReject = Decode('${base64(labels.reject)}')
$labelOpen = Decode('${base64(labels.open)}')
$labelClose = Decode('${base64(labels.close)}')
$labelView = Decode('${base64('查看')}')
$errorPrefix = Decode('${base64('banner failed: ')}')
$decisionPath = Decode('${base64(decisionPath)}')
$closePath = Decode('${base64(closePath)}')
$forcedTheme = Decode('${base64(options.forceTheme ?? '')}')
$topOffsetDip = ${Number(top)}
$cardWidthDipValue = ${Number(width)}
$cardHeightDipValue = ${Number(height)}
$marginDipValue = ${Number(options.margin ?? 0)}
$blurFactor = ${Number(options.blur ?? GLASS_BLUR_FACTOR)}
$saturationValue = ${Number(options.saturation ?? GLASS_SATURATION)}
$bevelDipValue = ${Number(options.bevelDip ?? GLASS_BEVEL_DIP)}
$lensValue = ${Number(options.lens ?? (raised ? GLASS_LENS : 1.17))}
$domeValue = ${Number(options.dome ?? GLASS_DOME)}
$dispersionValue = ${Number(options.dispersion ?? (raised ? GLASS_DISPERSION : 0.038))}

Add-Type -TypeDefinition @'
using System;
using System.Runtime.InteropServices;
public class ReminderNative {
  [DllImport("user32.dll")] public static extern bool SetProcessDPIAware();
  [DllImport("user32.dll")] public static extern bool SetForegroundWindow(IntPtr hWnd);
  [DllImport("user32.dll")] public static extern bool ShowWindow(IntPtr hWnd, int command);
  [DllImport("user32.dll")] public static extern bool FlashWindowEx(ref FLASHWINFO info);
  [DllImport("user32.dll")] public static extern IntPtr GetForegroundWindow();
  [DllImport("user32.dll")] public static extern bool SetWindowPos(IntPtr hWnd, IntPtr after, int x, int y, int cx, int cy, uint flags);
  [DllImport("user32.dll")] public static extern bool SetWindowDisplayAffinity(IntPtr hWnd, uint affinity);
  [DllImport("user32.dll")] public static extern int GetSystemMetrics(int index);
  [DllImport("gdi32.dll")] public static extern bool DeleteObject(IntPtr handle);
  [StructLayout(LayoutKind.Sequential)] public struct FLASHWINFO {
    public uint cbSize; public IntPtr hwnd; public uint flags; public uint count; public uint timeout;
  }
}
'@
[ReminderNative]::SetProcessDPIAware() | Out-Null

$script:dshHandle = [IntPtr]::Zero
try {
  $dsh = Get-Process -Name 'DeepSeek Harness' -ErrorAction SilentlyContinue | Where-Object { $_.MainWindowHandle -ne 0 } | Select-Object -First 1
  if ($dsh) {
    $script:dshHandle = $dsh.MainWindowHandle
${flashBlock}
  } else {
    Write-Note 'dsh window not found'
  }
} catch {}

if (${onlyIfUnfocused ? '$true' : '$false'}) {
  if ($script:dshHandle -ne [IntPtr]::Zero -and [ReminderNative]::GetForegroundWindow() -eq $script:dshHandle) {
    Write-Note 'completion banner skipped (dsh is focused)'
    Remove-Item -LiteralPath $MyInvocation.MyCommand.Path -ErrorAction SilentlyContinue
    exit
  }
  Write-Note 'dsh is not focused; showing completion banner'
}

${soundBlock}

$shown = $false
try {
  Add-Type -AssemblyName PresentationFramework, PresentationCore, WindowsBase, System.Xaml, System.Drawing

  $xaml = @'
<Window xmlns="http://schemas.microsoft.com/winfx/2006/xaml/presentation"
        xmlns:x="http://schemas.microsoft.com/winfx/2006/xaml"
        WindowStyle="None" AllowsTransparency="True" Background="Transparent"
        Topmost="True" ShowInTaskbar="False" ShowActivated="False"
        ResizeMode="NoResize" WindowStartupLocation="Manual" SnapsToDevicePixels="True" Opacity="0">
  <Window.Resources>
    <Style x:Key="Pill" TargetType="Button">
      <Setter Property="Foreground" Value="#FF141519"/>
      <Setter Property="FontFamily" Value="Microsoft YaHei UI"/>
      <Setter Property="FontSize" Value="13"/>
      <Setter Property="Padding" Value="18,9,18,10"/>
      <Setter Property="Margin" Value="8,0,0,0"/>
      <Setter Property="Cursor" Value="Hand"/>
      <Setter Property="BorderThickness" Value="1"/>
      <Setter Property="Template">
        <Setter.Value>
          <ControlTemplate TargetType="Button">
            <Border x:Name="PillBox" CornerRadius="19" Background="{TemplateBinding Background}"
                    BorderThickness="{TemplateBinding BorderThickness}" BorderBrush="{TemplateBinding BorderBrush}"
                    Padding="{TemplateBinding Padding}">
              <ContentPresenter HorizontalAlignment="Center" VerticalAlignment="Center"/>
            </Border>
            <ControlTemplate.Triggers>
              <Trigger Property="IsMouseOver" Value="True">
                <Setter TargetName="PillBox" Property="BorderBrush" Value="#BFFFFFFF"/>
              </Trigger>
              <Trigger Property="IsPressed" Value="True">
                <Setter TargetName="PillBox" Property="Opacity" Value="0.72"/>
              </Trigger>
            </ControlTemplate.Triggers>
          </ControlTemplate>
        </Setter.Value>
      </Setter>
    </Style>
  </Window.Resources>
  <Border x:Name="Card" CornerRadius="41" BorderThickness="0" BorderBrush="#4DFFFFFF">
    <Grid>
      <Grid x:Name="LayerHost">
        <Grid x:Name="LensClip" IsHitTestVisible="False">
          <Rectangle x:Name="GpuLens" Fill="Transparent"/>
        </Grid>
        <Border x:Name="PointerRim" CornerRadius="41" BorderThickness="2" IsHitTestVisible="False" Opacity="0"/>
        <Border x:Name="Shade" CornerRadius="41"/>
        <Border x:Name="TopGloss" Height="22" VerticalAlignment="Top" CornerRadius="41,41,0,0" IsHitTestVisible="False">
          <Border.Effect><BlurEffect Radius="7"/></Border.Effect>
        </Border>
        <Ellipse x:Name="TopGlint" Width="250" Height="18" HorizontalAlignment="Left" VerticalAlignment="Top"
                 Margin="44,-2,0,0" IsHitTestVisible="False">
          <Ellipse.Effect><BlurEffect Radius="6"/></Ellipse.Effect>
        </Ellipse>
        <Ellipse x:Name="BottomCaustic" Height="16" HorizontalAlignment="Stretch" VerticalAlignment="Bottom"
                 Margin="150,0,150,3" IsHitTestVisible="False">
          <Ellipse.Effect><BlurEffect Radius="6"/></Ellipse.Effect>
        </Ellipse>
        <Border x:Name="Rim" CornerRadius="41" BorderThickness="1"/>
      </Grid>
      <DockPanel Margin="26,16,20,16" LastChildFill="True">
        <Border x:Name="IconBadge" DockPanel.Dock="Left" Width="36" Height="36" CornerRadius="18" VerticalAlignment="Center">
          <TextBlock x:Name="IconText" Text="" FontSize="17" FontWeight="Bold" Foreground="#FFFFFFFF"
                     HorizontalAlignment="Center" VerticalAlignment="Center" FontFamily="Microsoft YaHei UI"/>
        </Border>
        <StackPanel DockPanel.Dock="Right" Orientation="Horizontal" VerticalAlignment="Center">
          <Button x:Name="RejectButton" Style="{StaticResource Pill}"/>
          <Button x:Name="OpenButton" Style="{StaticResource Pill}"/>
          <Button x:Name="PrimaryButton" Style="{StaticResource Pill}" FontWeight="SemiBold" Margin="9,0,0,0"/>
          <Button x:Name="CloseButton" Style="{StaticResource Pill}" Margin="10,0,0,0" Padding="10,5,10,6"
                  FontSize="12" BorderThickness="0"/>
        </StackPanel>
        <StackPanel Margin="14,0,22,0" VerticalAlignment="Center">
          <TextBlock x:Name="TitleText" FontSize="17" FontWeight="SemiBold" FontFamily="Microsoft YaHei UI"
                     TextTrimming="CharacterEllipsis" TextWrapping="NoWrap"/>
          <TextBlock x:Name="DetailText" Margin="0,5,0,0" FontSize="13" FontFamily="Microsoft YaHei UI"
                     TextTrimming="CharacterEllipsis" TextWrapping="NoWrap"/>
        </StackPanel>
      </DockPanel>
    </Grid>
  </Border>
</Window>
'@

  $window = [System.Windows.Markup.XamlReader]::Parse($xaml)
  $window.Width = $cardWidthDipValue + 2 * $marginDipValue
  $window.Height = $cardHeightDipValue + 2 * $marginDipValue
  $work = [System.Windows.SystemParameters]::WorkArea
  $finalLeft = $work.Left + ($work.Width - $cardWidthDipValue) / 2 - $marginDipValue
  $finalTop = $work.Top + $topOffsetDip - $marginDipValue
  $window.Left = $finalLeft
  $window.Top = $finalTop

  $card = $window.FindName('Card')
  $card.Margin = New-Object System.Windows.Thickness($marginDipValue)
  $shade = $window.FindName('Shade')
  $topGloss = $window.FindName('TopGloss')
  $topGlint = $window.FindName('TopGlint')
  $bottomCaustic = $window.FindName('BottomCaustic')
  $rim = $window.FindName('Rim')
  $iconBadge = $window.FindName('IconBadge')
  $iconText = $window.FindName('IconText')
  $titleBlock = $window.FindName('TitleText')
  $detailBlock = $window.FindName('DetailText')
  $primaryButton = $window.FindName('PrimaryButton')
  $rejectButton = $window.FindName('RejectButton')
  $openButton = $window.FindName('OpenButton')
  $closeButton = $window.FindName('CloseButton')

  $titleBlock.Text = $title
  $detailBlock.Text = $detail
  if ($variant -eq 'complete') {
    $iconText.Text = $iconComplete
    $iconBadge.Background = New-Object System.Windows.Media.SolidColorBrush([System.Windows.Media.Color]::FromRgb(52, 199, 89))
    $primaryButton.Content = $labelView
    $primaryButton.Visibility = [System.Windows.Visibility]::Visible
    $rejectButton.Visibility = [System.Windows.Visibility]::Collapsed
    $openButton.Visibility = [System.Windows.Visibility]::Collapsed
    $closeButton.Content = $labelClose
  } elseif ($kind -eq 'approval') {
    $iconText.Text = '!'
    $iconBadge.Background = New-Object System.Windows.Media.SolidColorBrush([System.Windows.Media.Color]::FromRgb(242, 163, 60))
    $primaryButton.Content = $labelAllow
    $rejectButton.Content = $labelReject
    $openButton.Content = $labelOpen
    $closeButton.Content = $labelClose
  } else {
    $iconText.Text = '?'
    $iconBadge.Background = New-Object System.Windows.Media.SolidColorBrush([System.Windows.Media.Color]::FromRgb(91, 157, 255))
    $primaryButton.Content = $labelOpen
    $rejectButton.Visibility = [System.Windows.Visibility]::Collapsed
    $openButton.Visibility = [System.Windows.Visibility]::Collapsed
    $closeButton.Content = $labelClose
  }

  # Show invisibly once to learn the real device-pixel rect; the snapshot mode
  # then captures the desktop behind the card, the clear mode skips the capture.
  $window.Show()
  $window.UpdateLayout()

  # A title or detail that had to be ellipsized keeps its full text on hover.
  try {
    $face = New-Object System.Windows.Media.Typeface('Microsoft YaHei UI')
    $culture = [System.Globalization.CultureInfo]::CurrentUICulture
    foreach ($item in @(@($titleBlock, $title, 17.0), @($detailBlock, $detail, 13.0))) {
      $block = $item[0]
      $text = [string]$item[1]
      if ([string]::IsNullOrEmpty($text) -or $block.ActualWidth -le 0) { continue }
      $formatted = New-Object System.Windows.Media.FormattedText($text, $culture,
        [System.Windows.FlowDirection]::LeftToRight, $face, [double]$item[2],
        [System.Windows.Media.Brushes]::Black, $null)
      if ($formatted.Width -gt $block.ActualWidth + 0.5) { $block.ToolTip = $text; Write-Note ('tooltip set on ' + $block.Name) }
    }
  } catch { Write-Note ('tooltip skipped: ' + $_.Exception.Message) }

  Start-Sleep -Milliseconds 90
  try {
    $bannerHandle = (New-Object System.Windows.Interop.WindowInteropHelper($window)).Handle
    [ReminderNative]::SetWindowPos($bannerHandle, [IntPtr](-1), 0, 0, 0, 0, 3) | Out-Null
    # WDA_EXCLUDEFROMCAPTURE hides a window from screen capture APIs only; the
    # user still sees it. Probe support once here, then toggle it per live frame.
    $script:captureExclusion = [ReminderNative]::SetWindowDisplayAffinity($bannerHandle, 0x11)
    [ReminderNative]::SetWindowDisplayAffinity($bannerHandle, 0x0) | Out-Null
  } catch { $script:captureExclusion = $false }
  Write-Note ('capture exclusion=' + $script:captureExclusion)
  $origin = $window.PointToScreen([System.Windows.Point]::new($marginDipValue, $marginDipValue))
  $corner = $window.PointToScreen([System.Windows.Point]::new($marginDipValue + $cardWidthDipValue, $marginDipValue + $cardHeightDipValue))
  $physWidth = [int]([Math]::Max(1, $corner.X - $origin.X))
  $physHeight = [int]([Math]::Max(1, $corner.Y - $origin.Y))
  $cardPhysX = [int]$origin.X
  $cardPhysY = [int]$origin.Y
  $cardPhysWidth = $physWidth
  $cardPhysHeight = $physHeight

  $isLight = $false
  if ($glassStyle -eq 'clear') {
    # Clear glass: no capture, no blur, no lens. The layered window is
    # semi-transparent, so the live desktop shows straight through a tinted pane.
    Write-Note 'glass style=clear (live background, no snapshot)'
  } else {
  # Keep a guard band for outward refraction. Only the central crop is displayed.
  $origin = $window.PointToScreen([System.Windows.Point]::new($marginDipValue, $marginDipValue))
  $corner = $window.PointToScreen([System.Windows.Point]::new($marginDipValue + $cardWidthDipValue, $marginDipValue + $cardHeightDipValue))
  $physWidth = [int]([Math]::Max(1, $corner.X - $origin.X))
  $physHeight = [int]([Math]::Max(1, $corner.Y - $origin.Y))
  $cardPhysX = [int]$origin.X
  $cardPhysY = [int]$origin.Y
  $cardPhysWidth = $physWidth
  $cardPhysHeight = $physHeight
  $dpiScale = $physWidth / [Math]::Max(1, $cardWidthDipValue)
  $radiusPx = 41.0 * $dpiScale
  $bevelPx = $bevelDipValue * $dpiScale
  $lensDllPath = Join-Path $env:TEMP '${GLASS_LENS_DLL}'
  if (Test-Path -LiteralPath $lensDllPath) {
    try { Add-Type -Path $lensDllPath } catch { Remove-Item -LiteralPath $lensDllPath -Force -ErrorAction SilentlyContinue }
  }
  if (-not ('GlassLens' -as [type])) {
    Add-Type -TypeDefinition @'
${GLASS_LENS_CSHARP}
'@ -ReferencedAssemblies System.Drawing
  }

  # Remote sessions cannot capture the composited desktop reliably: keep the
  # still snapshot and skip live refresh. Env switches exist for tests.
  $script:remoteSession = ($env:APPROVAL_ALERT_SIMULATE_RDP -eq '1')
  if (-not $script:remoteSession) {
    try { $script:remoteSession = ([ReminderNative]::GetSystemMetrics(0x1000) -ne 0) } catch {}
  }
  if ($env:APPROVAL_ALERT_SIMULATE_NO_WDA -eq '1') { $script:captureExclusion = $false }
  if ($script:remoteSession) {
    $script:captureExclusion = $false
    Write-Note 'remote session detected; live glass disabled'
  }

  $pillMode = $glassStyle -in @('pill','pill-standard')
  if ($pillMode) {
    $blurFactor = 4
    $bevelPx = 20 * $dpiScale
    $lensValue = [Math]::Min(60.0*$dpiScale, $cardPhysHeight/2.0)
    $radiusPx = $cardPhysHeight/2.0
    $pillCorner = [Windows.CornerRadius]::new($cardHeightDipValue/2.0)
    $card.CornerRadius = $shade.CornerRadius = $rim.CornerRadius = $pillCorner
  }
  # Reused buffers: per-frame GDI/GDI+ allocations and handles stay flat.
  $spaceX = [Math]::Min($cardPhysX, ([ReminderNative]::GetSystemMetrics(0) - $cardPhysX - $cardPhysWidth))
  $spaceY = [Math]::Min($cardPhysY, ([ReminderNative]::GetSystemMetrics(1) - $cardPhysY - $cardPhysHeight))
  $pad = [Math]::Max(0, [Math]::Min([int][Math]::Ceiling(20*$dpiScale), [Math]::Min($spaceX,$spaceY)))
  $srcW = $cardPhysWidth + 2*$pad
  $srcH = $cardPhysHeight + 2*$pad
  $script:frameStride = $srcW * 4
  $script:frameRect = New-Object System.Windows.Int32Rect(0, 0, $srcW, $srcH)
  $script:cardRect = New-Object System.Drawing.Rectangle(0, 0, $srcW, $srcH)
  $script:frame = New-Object System.Drawing.Bitmap($srcW, $srcH, [System.Drawing.Imaging.PixelFormat]::Format32bppArgb)
  $script:frameGraphics = [System.Drawing.Graphics]::FromImage($script:frame)
  if ($blurFactor -gt 1) {
    $script:smallW = [Math]::Max(1, [int]($srcW / $blurFactor))
    $script:smallH = [Math]::Max(1, [int]($srcH / $blurFactor))
    $script:smallRect = New-Object System.Drawing.Rectangle(0, 0, $script:smallW, $script:smallH)
    $script:small = New-Object System.Drawing.Bitmap($script:smallW, $script:smallH, [System.Drawing.Imaging.PixelFormat]::Format32bppArgb)
    $script:smallGraphics = [System.Drawing.Graphics]::FromImage($script:small)
    $script:smallGraphics.InterpolationMode = [System.Drawing.Drawing2D.InterpolationMode]::HighQualityBicubic
    if (-not $pillMode) {
      $script:blurred = New-Object System.Drawing.Bitmap($srcW, $srcH, [System.Drawing.Imaging.PixelFormat]::Format32bppArgb)
      $script:blurGraphics = [System.Drawing.Graphics]::FromImage($script:blurred)
      $script:blurGraphics.InterpolationMode = [System.Drawing.Drawing2D.InterpolationMode]::HighQualityBicubic
    }
  }
  $script:srcBytes = New-Object byte[] ($script:frameStride * $srcH)
  $script:dstBytes = New-Object byte[] ($script:frameStride * $srcH)
  $script:writeable = New-Object System.Windows.Media.Imaging.WriteableBitmap($srcW, $srcH, 96.0, 96.0, [System.Windows.Media.PixelFormats]::Bgra32, $null)
  $script:imageBrush = New-Object System.Windows.Media.ImageBrush($script:writeable)
  $script:imageBrush.Stretch = [System.Windows.Media.Stretch]::Fill
  $gpuLayer = $window.FindName('GpuLens')
  $script:gpu = $false
  $window.FindName('LensClip').Clip = [Windows.Media.RectangleGeometry]::new([Windows.Rect]::new(0,0,$cardWidthDipValue,$cardHeightDipValue),($radiusPx/$dpiScale),($radiusPx/$dpiScale))
  if (${gpuBridge && gpuShader ? '$true' : '$false'} -and $env:APPROVAL_ALERT_RENDERER -ne 'cpu' -and -not $script:remoteSession -and
      [Windows.Media.RenderCapability]::IsPixelShaderVersionSupported(3,0) -and
      [Windows.Media.RenderOptions]::ProcessRenderMode -ne 'SoftwareOnly') {
    try {
      Add-Type -TypeDefinition @'
${gpuBridge}
'@ -ReferencedAssemblies WindowsBase,PresentationCore,PresentationFramework
      $shaderText = @'
${gpuShader}
'@
      $params = @{ PAD=$pad; W=$cardPhysWidth; H=$cardPhysHeight; RADIUS=$radiusPx; BEVEL=$bevelPx; LENS=$lensValue; DOME=$domeValue; DISPERSION=$dispersionValue; SATURATION=$saturationValue }
      foreach ($key in $params.Keys) {
        $shaderText = $shaderText.Replace('__' + $key + '__', [Convert]::ToString($params[$key], [Globalization.CultureInfo]::InvariantCulture))
      }
      $effect = [GlassLensEffect]::new([ShaderCompiler]::Compile($shaderText,'main','ps_3_0'))
      $effect.Input = $script:imageBrush
      $gpuLayer.Effect = $effect
      $script:gpu = $true
    } catch { Write-Note ('GPU fallback: ' + $_.Exception.Message) }
  }
  Write-Note ('v5 GPU=' + $script:gpu)
  $script:lastHash = [long]0
  $script:hasLastHash = $false
  $script:lastLuminance = 0.0

  # One glass frame: capture -> light blur -> CPU lens -> WriteableBitmap, with
  # per-stage timings. Returns a metrics table, or $null when the capture failed.
  $scaleX = $cardPhysWidth / $card.ActualWidth
  $textLeft = $titleBlock.TranslatePoint([Windows.Point]::new(0,0),$card).X * $scaleX
  $textRight = $textLeft + $scaleX * [Math]::Max($titleBlock.DesiredSize.Width,$detailBlock.DesiredSize.Width)
  $buttonsLeft = $primaryButton.Parent.TranslatePoint([Windows.Point]::new(0,0),$card).X * $scaleX
  function Update-Glass([bool]$force) {
    $watch = [System.Diagnostics.Stopwatch]::StartNew()
    $excluded = $false
    try { $excluded = [ReminderNative]::SetWindowDisplayAffinity($bannerHandle, 0x11) } catch {}
    try {
      if ($script:hasLastHash -and -not $excluded) { throw 'Capture exclusion unavailable' }
      $swCap = [System.Diagnostics.Stopwatch]::StartNew()
      try {
        $script:frameGraphics.CopyFromScreen(($cardPhysX-$pad), ($cardPhysY-$pad), 0, 0, (New-Object System.Drawing.Size($srcW, $srcH)))
      } finally {
        if ($excluded) { try { [ReminderNative]::SetWindowDisplayAffinity($bannerHandle, 0x0) | Out-Null } catch {} }
      }
      $capMs = $swCap.Elapsed.TotalMilliseconds

      $swBlur = [System.Diagnostics.Stopwatch]::StartNew()
      $sourceBitmap = $script:frame
      if ($blurFactor -gt 1) {
        if (-not $pillMode) {
          $script:smallGraphics.DrawImage($script:frame, $script:smallRect)
          $script:blurGraphics.DrawImage($script:small, 0, 0, $srcW, $srcH)
          $sourceBitmap = $script:blurred
        }
      }
      $bitmapData = $sourceBitmap.LockBits($script:cardRect, [System.Drawing.Imaging.ImageLockMode]::ReadOnly, [System.Drawing.Imaging.PixelFormat]::Format32bppArgb)
      try { [System.Runtime.InteropServices.Marshal]::Copy($bitmapData.Scan0, $script:srcBytes, 0, $script:srcBytes.Length) } finally { $sourceBitmap.UnlockBits($bitmapData) }
      $blurMs = $swBlur.Elapsed.TotalMilliseconds

      # Skip the expensive lens pass when the backdrop did not change at all.
      $hash = [GlassLens]::Hash($script:srcBytes, $script:frameStride, $srcW, $srcH, 4)
      if ($script:gpu -and [GlassLensEffect]::HardwareRejected) {
        $gpuLayer.Effect = $null
        $script:gpu = $false
        $script:activeMs = 110
        $force = $true
        Write-Note 'GPU rejected, switching to CPU'
      }
      if (-not $force -and $script:hasLastHash -and $hash -eq $script:lastHash) {
        return @{ changed = $false; totalMs = $watch.Elapsed.TotalMilliseconds; captureMs = $capMs; blurMs = $blurMs; lensMs = 0.0; uploadMs = 0.0 }
      }
      $swLens = [System.Diagnostics.Stopwatch]::StartNew()
      $script:lastLuminance = [GlassLens]::AverageLuminance($script:srcBytes, $script:frameStride, $cardPhysWidth, $cardPhysHeight, 12)
      $threshold = if (-not $script:hasLastHash) {132} elseif ($script:lightTheme) {112} else {152}
      $lightFrame = if ($forcedTheme) { $forcedTheme -eq 'light' } else { $script:lastLuminance -gt $threshold }
      if ($pillMode) {
        $script:smallGraphics.DrawImage($script:frame, $script:smallRect)
        $soft = $script:small.LockBits($script:smallRect, [System.Drawing.Imaging.ImageLockMode]::ReadOnly, [System.Drawing.Imaging.PixelFormat]::Format32bppArgb)
        try {
          [System.Runtime.InteropServices.Marshal]::Copy($soft.Scan0, $script:dstBytes, 0, ($script:smallW*$script:smallH*4))
        } finally { $script:small.UnlockBits($soft) }
        if ($script:gpu) { $effect.Focus = [Windows.Media.Media3D.Point3D]::new(0,0,[double]$lightFrame) }
        [GlassLens]::BlendPill($script:srcBytes,$script:dstBytes,$srcW,$srcH,$script:smallW,$script:smallH,$pad,$dpiScale,$lightFrame,($glassStyle -eq 'pill-standard'))
      } else {
        [GlassLens]::Protect($script:srcBytes,$script:frameStride,$cardPhysWidth,$cardPhysHeight,$textLeft,$textRight,$buttonsLeft,$lightFrame)
      }
      $upload = $script:srcBytes
      if ($pillMode -and -not $script:gpu) {
        [GlassLens]::RenderPill($script:srcBytes,$script:frameStride,$cardPhysWidth,$cardPhysHeight,$radiusPx,$bevelPx,$lensValue,$lightFrame,$script:dstBytes)
        $upload = $script:dstBytes
      } elseif (-not $script:gpu) {
        [GlassLens]::RenderTo($script:srcBytes, $script:frameStride, $cardPhysWidth, $cardPhysHeight, $saturationValue, 0.012, $lensValue, $domeValue, $bevelPx, $radiusPx, $dispersionValue, ($glassStyle -eq 'flclash'), $script:dstBytes)
        $upload = $script:dstBytes
      }
      $lensMs = $swLens.Elapsed.TotalMilliseconds
      $swUp = [System.Diagnostics.Stopwatch]::StartNew()
      $script:writeable.WritePixels($script:frameRect, $upload, $script:frameStride, 0)
      if ($script:gpu) { $card.Background = [Windows.Media.Brushes]::Transparent } else {
        $script:imageBrush.Viewbox = [Windows.Rect]::new(($pad/$srcW),($pad/$srcH),($cardPhysWidth/$srcW),($cardPhysHeight/$srcH))
        $card.Background = $script:imageBrush
      }

      $script:lastHash = $hash
      $script:hasLastHash = $true
      $uploadMs = $swUp.Elapsed.TotalMilliseconds
      return @{ changed = $true; totalMs = $watch.Elapsed.TotalMilliseconds; captureMs = $capMs; blurMs = $blurMs; lensMs = $lensMs; uploadMs = $uploadMs }
    } catch {
      if ($excluded) { try { [ReminderNative]::SetWindowDisplayAffinity($bannerHandle, 0x0) | Out-Null } catch {} }
      Write-Note ('glass frame failed: ' + $_.Exception.Message)
      return $null
    }
  }

  $firstWatch = [System.Diagnostics.Stopwatch]::StartNew()
  $first = Update-Glass $true
  if ($first -eq $null) {
    $isLight = $false
    Write-Note 'glass frame failed on first draw'
  } else {
    Write-Note ('glass ready ms=' + [int]$firstWatch.ElapsedMilliseconds + ' capture=' + [int]$first.captureMs + ' blur=' + [int]$first.blurMs + ' lens=' + [int]$first.lensMs + ' upload=' + [int]$first.uploadMs)
  }

  # Live glass refresh: re-copy the screen behind the card a few times a second.
  # The banner is hidden from capture APIs only for the copy itself, so ordinary
  # screenshots still include it; unchanged backdrops skip the lens pass.
  $script:liveFrames = 0
  $script:liveSkipped = 0
  $script:liveFailures = 0
  $script:skipsSinceRender = 0
  $script:liveTimer = New-Object System.Windows.Threading.DispatcherTimer
  $script:activeMs = if ($script:gpu) { 33 } else { 110 }
  $script:liveTimer.Interval = [TimeSpan]::FromMilliseconds($script:activeMs)
  $script:liveTimer.Add_Tick({
    # Safety net: force one real frame after a long untouched stretch.
    $forceRefresh = $false
    if ($script:skipsSinceRender -ge 40) {
      $forceRefresh = $true
      $script:skipsSinceRender = 0
    }
    $glassFrame = Update-Glass $forceRefresh
    if ($glassFrame -eq $null) {
      $script:liveFailures++
      if ($script:liveFailures -ge 4) {
        $script:liveTimer.Stop()
        Write-Note 'live refresh stopped (capture failed 4 times)'
      }
      return
    }
    $script:liveFailures = 0
    if (-not $glassFrame.changed) {
      if ($script:skipsSinceRender -ge 3) { $script:liveTimer.Interval = [TimeSpan]::FromMilliseconds(180) }
      $script:liveSkipped++
      $script:skipsSinceRender++
      if (($script:liveSkipped % 20) -eq 1) { Write-Note ('live frames=' + $script:liveFrames + ' skipped=' + $script:liveSkipped + ' ms=' + [int]$glassFrame.totalMs) }
      return
    }
    $script:skipsSinceRender = 0
    $script:liveTimer.Interval = [TimeSpan]::FromMilliseconds($script:activeMs)
    if (-not $forcedTheme -and (($script:lightTheme -and $script:lastLuminance -le 112) -or
        (-not $script:lightTheme -and $script:lastLuminance -gt 152))) {
      Set-GlassTheme (-not $script:lightTheme)
    }
    $script:liveFrames++
    if ($script:liveFrames -le 3 -or ($script:liveFrames % 20) -eq 0 -or $env:APPROVAL_ALERT_METRICS -eq 'all') {
      Write-Note ('live frames=' + $script:liveFrames + ' ms=' + [int]$glassFrame.totalMs + ' capture=' + [int]$glassFrame.captureMs + ' blur=' + [int]$glassFrame.blurMs + ' lens=' + [int]$glassFrame.lensMs + ' upload=' + [int]$glassFrame.uploadMs + ' skipped=' + $script:liveSkipped)
    }
  })
  if ($liveRefresh -and $script:captureExclusion) {
    $script:liveTimer.Start()
  } elseif ($liveRefresh) {
    Write-Note 'live refresh unavailable (capture exclusion refused); keeping the still snapshot'
  }

  # Liquid Glass adapts to what is behind it: the first frame's average
  # luminance picks the matching material and label colors.
  $isLight = $script:lastLuminance -gt 132
  if ($forcedTheme -eq 'light') { $isLight = $true }
  if ($forcedTheme -eq 'dark') { $isLight = $false }
  Write-Note ('glass theme luminance=' + [int]$script:lastLuminance + ' light=' + $isLight)
  }

  function New-Brush([int]$alpha, [int]$red, [int]$green, [int]$blue) {
    return New-Object System.Windows.Media.SolidColorBrush([System.Windows.Media.Color]::FromArgb($alpha, $red, $green, $blue))
  }
  function New-VerticalBrush([int]$alpha1, [int]$alpha2, [int]$red, [int]$green, [int]$blue) {
    $brush = New-Object System.Windows.Media.LinearGradientBrush
    $brush.StartPoint = '0.5,0'
    $brush.EndPoint = '0.5,1'
    $brush.GradientStops.Add((New-Object System.Windows.Media.GradientStop([System.Windows.Media.Color]::FromArgb($alpha1, $red, $green, $blue), 0.0)))
    $brush.GradientStops.Add((New-Object System.Windows.Media.GradientStop([System.Windows.Media.Color]::FromArgb($alpha2, $red, $green, $blue), 1.0)))
    return $brush
  }
  function New-RimBrush([int]$alphaTop, [int]$alphaMiddle) {
    $brush = New-Object System.Windows.Media.LinearGradientBrush
    $brush.StartPoint = '0,0'
    $brush.EndPoint = '1,1'
    $brush.GradientStops.Add((New-Object System.Windows.Media.GradientStop([System.Windows.Media.Color]::FromArgb($alphaTop, 255, 255, 255), 0.0)))
    $brush.GradientStops.Add((New-Object System.Windows.Media.GradientStop([System.Windows.Media.Color]::FromArgb(26, 255, 255, 255), 0.17)))
    $brush.GradientStops.Add((New-Object System.Windows.Media.GradientStop([System.Windows.Media.Color]::FromArgb($alphaMiddle, 255, 255, 255), 0.55)))
    $brush.GradientStops.Add((New-Object System.Windows.Media.GradientStop([System.Windows.Media.Color]::FromArgb($alphaTop, 255, 255, 255), 1.0)))
    return $brush
  }
  function New-TopRimBrush([int]$alpha) {
    $brush = New-Object System.Windows.Media.LinearGradientBrush
    $brush.StartPoint = '0.5,0'
    $brush.EndPoint = '0.5,1'
    $brush.GradientStops.Add((New-Object System.Windows.Media.GradientStop([System.Windows.Media.Color]::FromArgb($alpha, 255, 255, 255), 0.0)))
    $brush.GradientStops.Add((New-Object System.Windows.Media.GradientStop([System.Windows.Media.Color]::FromArgb([int]($alpha * 0.38), 255, 255, 255), 0.10)))
    $brush.GradientStops.Add((New-Object System.Windows.Media.GradientStop([System.Windows.Media.Color]::FromArgb(0, 255, 255, 255), 0.36)))
    return $brush
  }
  function New-SheenBrush([int]$alphaTop, [int]$alphaBottom) {
    $brush = New-Object System.Windows.Media.LinearGradientBrush
    $brush.StartPoint = '0.5,0'
    $brush.EndPoint = '0.5,1'
    $brush.GradientStops.Add((New-Object System.Windows.Media.GradientStop([System.Windows.Media.Color]::FromArgb($alphaTop, 255, 255, 255), 0.0)))
    $brush.GradientStops.Add((New-Object System.Windows.Media.GradientStop([System.Windows.Media.Color]::FromArgb([int](($alphaTop + $alphaBottom) * 0.45), 255, 255, 255), 0.55)))
    $brush.GradientStops.Add((New-Object System.Windows.Media.GradientStop([System.Windows.Media.Color]::FromArgb($alphaBottom, 255, 255, 255), 1.0)))
    return $brush
  }
  function New-PrimaryBrush {
    $brush = New-Object System.Windows.Media.LinearGradientBrush
    $brush.StartPoint = '0.1,0'
    $brush.EndPoint = '0.9,1'
    $brush.GradientStops.Add((New-Object System.Windows.Media.GradientStop([System.Windows.Media.Color]::FromRgb(49, 148, 255), 0.0)))
    $brush.GradientStops.Add((New-Object System.Windows.Media.GradientStop([System.Windows.Media.Color]::FromRgb(10, 114, 248), 0.45)))
    $brush.GradientStops.Add((New-Object System.Windows.Media.GradientStop([System.Windows.Media.Color]::FromRgb(6, 97, 226), 1.0)))
    return $brush
  }

  $closeButton.Background = New-Object System.Windows.Media.SolidColorBrush([System.Windows.Media.Colors]::Transparent)
  $closeButton.BorderBrush = New-Object System.Windows.Media.SolidColorBrush([System.Windows.Media.Colors]::Transparent)

  function Set-GlassTheme([bool]$isLight) {
  $script:lightTheme = $isLight
  $rim.BorderBrush = New-RimBrush 95 7
  if ($isLight) {
    # Milky, luminous glass with dark vibrant labels.
    $shade.Background = New-VerticalBrush 44 32 251 252 255
    $card.BorderBrush = New-Brush 32 8 12 20
    $titleBlock.Foreground = New-Brush 255 22 24 29
    $detailBlock.Foreground = New-Brush 255 22 24 29
    $labelHalo = New-Object System.Windows.Media.Effects.DropShadowEffect
    $labelHalo.Color = [System.Windows.Media.Colors]::White
    $labelHalo.BlurRadius = 7
    $labelHalo.ShadowDepth = 0
    $labelHalo.Opacity = 0.35
    $titleBlock.Effect = $labelHalo
    $detailBlock.Effect = $labelHalo
    $primaryButton.Foreground = New-Brush 255 255 255 255
    $primaryButton.Background = New-PrimaryBrush
    $primaryButton.BorderBrush = New-Brush 110 255 255 255
    $glow = New-Object System.Windows.Media.Effects.DropShadowEffect
    $glow.Color = [System.Windows.Media.Color]::FromRgb(10, 114, 248)
    $glow.BlurRadius = 20
    $glow.ShadowDepth = 6
    $glow.Opacity = 0.14
    $primaryButton.Effect = $glow
    foreach ($ghost in @($rejectButton, $openButton)) {
      $ghost.Foreground = New-Brush 255 22 24 29
      $ghost.Background = New-VerticalBrush 205 138 255 255 255
      $ghost.BorderBrush = New-Brush 160 255 255 255
    }
    $closeButton.Foreground = New-Brush 150 22 24 29
  } else {
    # Dark translucent glass with white labels.
    $shade.Background = New-VerticalBrush 36 52 13 16 25
    $card.BorderBrush = New-Brush 46 0 0 0
    $titleBlock.Foreground = New-Brush 255 255 255 255
    $detailBlock.Foreground = New-Brush 237 255 255 255
    $labelShadow = New-Object System.Windows.Media.Effects.DropShadowEffect
    $labelShadow.BlurRadius = 5
    $labelShadow.ShadowDepth = 1
    $labelShadow.Opacity = 0.65
    $titleBlock.Effect = $labelShadow
    $detailBlock.Effect = $labelShadow
    $primaryButton.Foreground = New-Brush 255 255 255 255
    $primaryButton.Background = New-PrimaryBrush
    $primaryButton.BorderBrush = New-Brush 70 255 255 255
    $glow = New-Object System.Windows.Media.Effects.DropShadowEffect
    $glow.Color = [System.Windows.Media.Color]::FromRgb(10, 114, 248)
    $glow.BlurRadius = 18
    $glow.ShadowDepth = 5
    $glow.Opacity = 0.12
    $primaryButton.Effect = $glow
    foreach ($ghost in @($rejectButton, $openButton)) {
      $ghost.Foreground = New-Brush 255 255 255 255
      $ghost.Background = New-VerticalBrush 41 26 255 255 255
      $ghost.BorderBrush = New-Brush 60 255 255 255
    }
    $closeButton.Foreground = New-Brush 165 255 255 255
  }

  if ($pillMode -and $script:hasLastHash) {
    $shade.Background = [Windows.Media.Brushes]::Transparent
    $rim.BorderThickness = [Windows.Thickness]::new(0.67)
    if ($isLight) {
      $rim.BorderBrush = New-Brush 28 0 0 0
    } else {
      $rim.BorderBrush = New-Brush 0 0 0 0
    }
    $titleBlock.Effect = $null
    $detailBlock.Effect = $null
    $primaryButton.Effect = $null
  }
  if ($glassStyle -eq 'clear') {
    # Neutral smoked pane: the desktop behind stays perfectly sharp and live.
    $clearTint = New-Object System.Windows.Media.LinearGradientBrush
    $clearTint.StartPoint = '0.5,0'
    $clearTint.EndPoint = '0.5,1'
    $clearTint.GradientStops.Add((New-Object System.Windows.Media.GradientStop([System.Windows.Media.Color]::FromArgb(56, 18, 20, 26), 0.0)))
    $clearTint.GradientStops.Add((New-Object System.Windows.Media.GradientStop([System.Windows.Media.Color]::FromArgb(92, 12, 14, 19), 1.0)))
    $card.Background = $clearTint
    $shade.Background = New-Object System.Windows.Media.SolidColorBrush([System.Windows.Media.Colors]::Transparent)
    $topGloss.Background = New-SheenBrush 132 0
    $topGlint.Fill = New-SheenBrush 170 0
    $bottomCaustic.Fill = New-SheenBrush 0 40
    $rim.BorderBrush = New-TopRimBrush 190
  } elseif (-not $script:hasLastHash) {
    $card.Background = New-VerticalBrush 242 248 25 27 34
    $rim.BorderBrush = New-TopRimBrush 125
  }

  }
  Set-GlassTheme $isLight
  $pointerRim = $window.FindName('PointerRim')
  $shine = [Windows.Media.RadialGradientBrush]::new([Windows.Media.Colors]::White,[Windows.Media.Colors]::Transparent)
  $shine.RadiusX = 0.22
  $shine.RadiusY = 0.95
  $pointerRim.BorderBrush = $shine
  $card.Add_MouseMove({
    if ($pillMode) { return }
    $pos = $_.GetPosition($card)
    $shine.Center = $shine.GradientOrigin = [Windows.Point]::new(($pos.X / $card.ActualWidth),($pos.Y / $card.ActualHeight))
    if ($script:gpu) {
      $effect.BeginAnimation([GlassLensEffect]::FocusProperty,$null)
      $effect.Focus = [Windows.Media.Media3D.Point3D]::new($shine.Center.X,$shine.Center.Y,1)
    }
    $pointerRim.Opacity = 0.8
  })
  $card.Add_MouseLeave({
    if ($pillMode) { return }
    $pointerRim.Opacity = 0
    if ($script:gpu) {
      $effect.BeginAnimation([GlassLensEffect]::FocusProperty,$null)
      $from = $effect.Focus
      $effect.Focus = [Windows.Media.Media3D.Point3D]::new($from.X,$from.Y,0)
      $fade = [Windows.Media.Animation.Point3DAnimation]::new($from,$effect.Focus,[Windows.Duration]::new([TimeSpan]::FromMilliseconds(170)))
      $fade.FillBehavior = 'Stop'
      $effect.BeginAnimation([GlassLensEffect]::FocusProperty,$fade)
    }
  })
  $script:closing = $false
  function Write-Decision([string]$value) {
    if ($script:closing) { return }
    $script:closing = $true
    try {
      [System.IO.File]::WriteAllText($decisionPath, $value)
    } catch {
$script:closing = $false
      Write-Note ('decision write failed: ' + $_.Exception.Message)
      return
    }
    try {
      $fadeOut = New-Object System.Windows.Media.Animation.DoubleAnimation(1.0, 0.0, [System.Windows.Duration]::new([TimeSpan]::FromMilliseconds(170)))
      $fadeOut.Add_Completed({ try { $window.Close() } catch {} })
      $window.BeginAnimation([System.Windows.Window]::OpacityProperty, $fadeOut)
    } catch {
      try { $window.Close() } catch {}
    }
  }
  function Focus-Dsh() {
    try {
      $dsh = Get-Process -Name 'DeepSeek Harness' -ErrorAction SilentlyContinue | Where-Object { $_.MainWindowHandle -ne 0 } | Select-Object -First 1
      if ($dsh) {
        [ReminderNative]::ShowWindow($dsh.MainWindowHandle, 9) | Out-Null
        [ReminderNative]::SetForegroundWindow($dsh.MainWindowHandle) | Out-Null
        Write-Note 'dsh focused'
      }
    } catch {
      Write-Note ('focus failed: ' + $_.Exception.Message)
    }
  }

  $primaryButton.Add_Click({ if ($kind -eq 'approval') { Write-Decision 'allow' } else { Focus-Dsh; Write-Decision 'open' } })
  $rejectButton.Add_Click({ Write-Decision 'reject' })
  $openButton.Add_Click({ Focus-Dsh })
  $closeButton.Add_Click({ Write-Decision 'dismiss' })

  if (${dismissOnClick ? '$true' : '$false'}) {
    $window.Add_PreviewMouseLeftButtonDown({
      Write-Note 'banner clicked'
      Write-Decision 'dismiss'
    })
  }

  $window.Add_Closed({
    try { $closeTimer.Stop() } catch {}
    try { $focusTimer.Stop() } catch {}
    try { $liveTimer.Stop() } catch {}
    try { $soundTimer.Stop() } catch {}
    Write-Note ('glass stats frames=' + [int]$script:liveFrames + ' skipped=' + [int]$script:liveSkipped)
    Write-Note 'banner closed'
    [System.Windows.Threading.Dispatcher]::CurrentDispatcher.InvokeShutdown()
  })

  if (${closeOnFocus ? '$true' : '$false'}) {
    $focusTimer = New-Object System.Windows.Threading.DispatcherTimer
    $focusTimer.Interval = [TimeSpan]::FromMilliseconds(160)
    $focusTimer.Add_Tick({
      if ($script:dshHandle -ne [IntPtr]::Zero -and [ReminderNative]::GetForegroundWindow() -eq $script:dshHandle) {
        $focusTimer.Stop()
        Write-Note 'dsh focused; closing banner'
        Write-Decision 'dismiss'
      }
    })
    $focusTimer.Start()
  }

  $closeTimer = New-Object System.Windows.Threading.DispatcherTimer
  $closeTimer.Interval = [TimeSpan]::FromMilliseconds(200)
  $closeTimer.Add_Tick({ if (Test-Path -LiteralPath $closePath) { $closeTimer.Stop(); Write-Decision 'panel' } })
  $closeTimer.Start()

  $soundTimer = New-Object System.Windows.Threading.DispatcherTimer
  $soundTimer.Interval = [TimeSpan]::FromMilliseconds(1250)
  $soundTimer.Add_Tick({
    $soundTimer.Stop()
    try { $script:soundPlayer.Play(); Write-Note 'sound started 2/2' } catch {}
  })
  if (${playSound ? '$true' : '$false'}) { $soundTimer.Start() }

  $window.Top = $finalTop - ($window.Height + 30)
  $ease = New-Object System.Windows.Media.Animation.CubicEase
  $ease.EasingMode = [System.Windows.Media.Animation.EasingMode]::EaseOut
  $slide = New-Object System.Windows.Media.Animation.DoubleAnimation([double]($finalTop - ($window.Height + 30)), [double]$finalTop, [System.Windows.Duration]::new([TimeSpan]::FromMilliseconds(${Number(slideMs ?? 360)})))
  $slide.EasingFunction = $ease
  $window.BeginAnimation([System.Windows.Window]::TopProperty, $slide)
  $fadeIn = New-Object System.Windows.Media.Animation.DoubleAnimation(0.0, 1.0, [System.Windows.Duration]::new([TimeSpan]::FromMilliseconds(240)))
  $window.BeginAnimation([System.Windows.Window]::OpacityProperty, $fadeIn)

  $shown = $true
  Write-Note ('banner shown at ' + $cardPhysX + ',' + $cardPhysY + ' ' + $cardPhysWidth + 'x' + $cardPhysHeight)
  [System.Windows.Threading.Dispatcher]::Run()
} catch {
  Write-Note ($errorPrefix + $_.Exception.Message)
} finally {
  # Release the reusable glass pipeline objects and the image brush.
  foreach ($glassGraphics in @($script:frameGraphics, $script:smallGraphics, $script:blurGraphics)) {
    try { if ($glassGraphics -ne $null) { $glassGraphics.Dispose() } } catch {}
  }
  foreach ($glassBitmap in @($script:frame, $script:small, $script:blurred)) {
    try { if ($glassBitmap -ne $null) { $glassBitmap.Dispose() } } catch {}
  }
  try { if ($script:imageBrush -ne $null) { $card.Background = $null } } catch {}
  if (-not $shown) {
    Start-Sleep -Milliseconds 300
  }
}

Remove-Item -LiteralPath $MyInvocation.MyCommand.Path -ErrorAction SilentlyContinue
`
}

/**
 * Open one reminder banner and return its decision promise.
 * @param options - banner content and placement.
 * @returns banner handle, or null when the stack is full.
 */
function openBanner(options) {
  if (activeBanners.size >= MAX_BANNERS) {
    log('stack-full')
    return null
  }
  cleanupStaleFiles()
  const now = Date.now()
  const playSound = now - lastSoundAt >= THROTTLE_MS
  if (playSound) lastSoundAt = now
  bannerSeq += 1
  const id = `${process.pid}-${Date.now()}-${bannerSeq}`
  const scriptFile = join(tmpdir(), `${FILE_PREFIX}${id}.ps1`)
  const decisionPath = join(tmpdir(), `${FILE_PREFIX}${id}.decision`)
  const closePath = join(tmpdir(), `${FILE_PREFIX}${id}.close`)
  const slot = activeBanners.size
  const top = BANNER_TOP_DIP + slot * (BANNER_HEIGHT_DIP + BANNER_GAP_DIP)

  try {
    writeFileSync(scriptFile, bannerScript({
      kind: options.kind,
      title: options.title,
      detail: options.lines.join(' · '),
      labels: {
        allow: '允许一次',
        reject: '拒绝',
        open: '去处理',
        close: '✕',
      },
      top,
      width: BANNER_WIDTH_DIP,
      height: BANNER_HEIGHT_DIP,
      margin: BANNER_MARGIN_DIP,
      blur: GLASS_BLUR_FACTOR,
      slideMs: SLIDE_MS,
      forceTheme: options.forceTheme ?? FORCED_THEME,
      style: options.style ?? readGlassStyle(),
      live: options.live ?? GLASS_LIVE,
      variant: options.variant ?? 'reminder',
      flash: options.flash !== false,
      closeOnFocus: options.closeOnFocus === true,
      onlyIfUnfocused: options.onlyIfUnfocused === true,
      dismissOnClick: options.dismissOnClick === true,
      playSound,
      decisionPath,
      closePath,
    }), 'ascii')
  } catch (error) {
    log(`script write failed: ${error.message}`)
    return null
  }

  let child
  try {
    // Not detached: a detached child on Windows exits without running the script.
    child = spawn('powershell.exe', [
      '-NoProfile',
      '-NonInteractive',
      '-WindowStyle',
      'Hidden',
      '-ExecutionPolicy',
      'Bypass',
      '-File',
      scriptFile,
    ], { windowsHide: true, stdio: 'ignore' })
  } catch (error) {
    log(`banner spawn failed: ${error.message}`)
    return null
  }
  child.on('error', (error) => log(`banner process error: ${error.message}`))

  let timer
  let settled = false
  const finish = (value) => {
    if (settled) return
    settled = true
    clearInterval(timer)
    resolveDecision(value)
  }
  let resolveDecision
  const decision = new Promise((resolve) => {
    resolveDecision = resolve
    timer = setInterval(() => {
      let value = ''
      try {
        value = readFileSync(decisionPath, 'utf8').trim()
      } catch {
        return
      }
      if (value.length === 0) return
      log("banner decision received: " + value)
      finish(value)
      cleanup(id, false)
      setTimeout(() => {
        try {
          child.kill()
        } catch {
          /* already gone */
        }
      }, 1200)
    }, 140)
  })
  child.on('exit', (code) => {
    log(`banner process exited code=${code}`)
    activeBanners.delete(id)
    // A closed banner (crash, panel answer elsewhere, request withdrawn) must not
    // leave the approval waiting on this promise.
    finish('panel')
  })

  const entry = {
    id,
    child,
    decision,
    /** Ask the banner to play its exit animation and close. */
    requestClose() {
      try {
        writeFileSync(closePath, 'close')
      } catch {
        /* banner may already be gone */
      }
    },
  }
  activeBanners.set(id, entry)
  log(`${options.variant === 'complete' ? 'completion raised' : 'reminder raised'}: kind=${options.kind} detail=${options.lines.join(' | ').slice(0, 200)}`)
  return entry
}

/** Remove one banner's files (the log is shared and kept). */
function cleanup(id, includeDecision = true) {
  for (const suffix of includeDecision ? ['.ps1', '.decision', '.close'] : ['.ps1', '.close']) {
    try {
      rmSync(join(tmpdir(), `${FILE_PREFIX}${id}${suffix}`), { force: true })
    } catch {
      /* ignore */
    }
  }
}

/** Minimum spacing between two completion banners. */
const COMPLETION_COOLDOWN_MS = 4000
let lastCompletionAt = 0

/** Human title for one turn-end reason. */
function completionTitle(reason) {
  const kind = reason !== null && typeof reason === 'object' ? String(reason.kind ?? '') : ''
  if (kind === 'completed') return '任务已完成'
  if (kind === 'error') return '任务已结束（出错）'
  if (kind === 'aborted') return '任务已停止'
  if (kind === 'blocked') return '任务已暂停'
  if (kind === 'max-tokens') return '任务已结束（长度上限）'
  return '任务已结束'
}

/** Whether one session belongs to the user rather than to a subagent. */
function isPrimarySession(session) {
  try {
    const header = session?.header
    if (header === null || header === undefined) return true
    if (header.origin === 'subagent') return false
    return !(Number(header.delegationDepth ?? 0) > 0)
  } catch {
    return true
  }
}

/**
 * Report a finished turn in a banner, but only while DSH is not the foreground
 * window. The focus test runs inside the banner script, so the sound never plays
 * when the user is already looking at DSH, and the banner closes itself as soon
 * as DSH gains focus (or on a click).
 */
function showCompletionReminder(event) {
  const now = Date.now()
  if (now - lastCompletionAt < COMPLETION_COOLDOWN_MS) return
  lastCompletionAt = now
  if (activeBanners.size > 0) {
    log('completion banner skipped (a reminder is already visible)')
    return
  }
  let banner = null
  try {
    banner = openBanner({
      kind: 'complete',
      variant: 'complete',
      title: completionTitle(event?.data?.reason),
      lines: ['点击「查看」回到 DeepSeek Harness，点横幅任意处关闭'],
      flash: false,
      closeOnFocus: true,
      onlyIfUnfocused: true,
      dismissOnClick: true,
    })
  } catch (error) {
    log(`completion banner failure: ${error.message}`)
    return
  }
  if (banner === null) return
  banner.decision.then((value) => log(`completion banner settled: ${value}`), () => {})
}

/** Detail lines for one pending question batch. */function questionLines(request) {
  const questions = Array.isArray(request?.questions) ? request.questions : []
  const first = questions[0]
  const lines = []
  if (first !== undefined && typeof first.question === 'string' && first.question.length > 0) {
    lines.push(first.question.slice(0, 160))
  }
  const extras = []
  if (questions.length > 1) extras.push(`共 ${questions.length} 个问题`)
  const options = first !== undefined && Array.isArray(first.options) ? first.options.length : 0
  if (options > 0) extras.push(`${options} 个选项`)
  if (extras.length > 0) lines.push(extras.join(' · '))
  if (lines.length === 0) lines.push('等待你的选择')
  return lines
}

/** Approval detail lines: the tool and the requester reason. */
function approvalLines(request) {
  const lines = []
  if (typeof request?.toolName === 'string' && request.toolName.length > 0) lines.push(request.toolName)
  if (typeof request?.reason === 'string' && request.reason.length > 0) lines.push(request.reason.slice(0, 160))
  if (lines.length === 0) lines.push('等待你的允许或拒绝')
  return lines
}

/**
 * Observe every pending approval and question, remind the user, then delegate.
 * @param ctx - Host plugin context.
 */
export function apply(ctx) {
  ctx.inject(['connection'], (host) => {
    host.effect(() => host.connection.fetch.register({
      path: '/api/approval-alert/render-style',
      methods: ['GET', 'POST'],
      requestBody: 'buffered',
      fetch: renderSettings,
    }), 'approval-alert: render settings')
  })
  warmGlassLens()

  ctx.effect(() => ctx.on('approval/request', function (request, next) {
    let banner = null
    try {
      banner = openBanner({ kind: 'approval', title: '需要你确认权限', lines: approvalLines(request) })
    } catch (error) {
      log(`approval banner failure: ${error.message}`)
    }
    // Run the rest of the waterfall synchronously: deferring it made the Host
    // treat the request as fully taken over and skip its own approval panel.
    let panel
    try {
      panel = next()
    } catch (error) {
      panel = Promise.reject(error)
    }
    if (banner === null) return panel
    return (async () => {
      const click = banner.decision.then((value) => ({ source: 'banner', value }))
      const answered = panel.then((value) => ({ source: 'panel', value }))
      let winner = await Promise.race([click, answered])
      while (winner.source === 'banner' && winner.value === 'open') {
        // Focusing DSH does not decide anything: keep waiting for a real answer.
        winner = await Promise.race([banner.decision, answered])
      }
      if (winner.source === 'banner') {
        banner.requestClose()
        if (winner.value === 'allow') {
          log('decision from banner: allowed-once')
          return 'allowed-once'
        }
        if (winner.value === 'reject') {
          log('decision from banner: rejected')
          return 'rejected'
        }
        // dismiss/panel: defer to the browser panel.
        return (await answered).value
      }
      banner.requestClose()
      return winner.value
    })()
  }, { prepend: true, global: true }), 'approval-alert: approval reminder')

  ctx.effect(() => ctx.on('user-questions/request', function (request, next) {
    let banner = null
    try {
      banner = openBanner({ kind: 'question', title: '需要你选择 / 回答', lines: questionLines(request) })
    } catch (error) {
      log(`question banner failure: ${error.message}`)
    }
    // Same as approvals: let the Host start its own question panel right away.
    let panel
    try {
      panel = next()
    } catch (error) {
      panel = Promise.reject(error)
    }
    if (banner !== null) {
      const settle = () => banner.requestClose()
      panel.then(settle, settle)
    }
    return panel
  }, { prepend: true, global: true }), 'approval-alert: question reminder')

  // A finished turn is reported quietly, and only when DSH is not in front.
  ctx.effect(() => ctx.on('session/event', function (session, event) {
    if (event === null || typeof event !== 'object' || event.type !== 'turn/end') return
    if (!isPrimarySession(session)) return
    showCompletionReminder(event)
  }, { global: true }), 'approval-alert: turn completion reminder')

  ctx.effect(() => () => {
    for (const banner of activeBanners.values()) banner.requestClose()
  }, 'approval-alert: banner cleanup')

  log('reminder active (approvals + questions + turn completion, Liquid Glass banner)')
}
