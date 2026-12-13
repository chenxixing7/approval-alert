// Coordinates are physical pixels. The rounded bevel slopes into a flat face.
sampler2D backdrop : register(s0);
float3 focus : register(c0);
float travel(float slope, float ior) {
  // tan(incident angle - transmitted angle), simplified using Snell's law.
  float k = sqrt(ior * ior + (ior * ior - 1) * slope * slope);
  return slope * (k - 1) / (k + slope * slope);
}
float4 main(float2 uv : TEXCOORD) : COLOR {
  float2 size = float2(__W__, __H__);
  float2 p = (uv - 0.5) * size;
  float2 q = abs(p) - size * 0.5 + __RADIUS__;
  float2 o = max(q, 0);
  float len = length(o);
  float depth = __RADIUS__ - len - min(max(q.x, q.y), 0);
  float2 axis = q.x > q.y ? float2(1,0) : float2(0,1);
  float2 n = -sign(p) * (len > 0 ? o / max(len,0.0001) : axis);
  float u = saturate(1 - depth / __BEVEL__);
  float2 delta = (uv - focus.xy) * size / size.y;
  float nearPointer = focus.z * saturate(1 - dot(delta,delta) * 0.65);
  nearPointer *= nearPointer;
  float slope = 2.4 * u * u;
  float2 source = size + 2.0 * __PAD__;
  float2 ray = -n * (__BEVEL__ * __LENS__) / source;
  ray *= 1 + 0.28 * nearPointer;
  float2 base = 0.5 + p * (1 - __DOME__) / source;
  float3 rgb;
  rgb.r = tex2D(backdrop,base + ray * travel(slope,1.49 - __DISPERSION__)).r;
  rgb.g = tex2D(backdrop,base + ray * travel(slope,1.49)).g;
  rgb.b = tex2D(backdrop,base + ray * travel(slope,1.49 + __DISPERSION__)).b;
  float luma = dot(rgb,float3(0.2126,0.7152,0.0722));
  rgb = lerp(luma.xxx,rgb,__SATURATION__) + 0.012;
  float grazing = 1 - rsqrt(1 + slope * slope);
  float fresnel = 0.039 + 0.961 * pow(saturate(grazing),5);
  float nx=-n.x, ny=-n.y, ux=2*uv.x-1, t=1-u, falloff=u*u;
  float key = -0.54 * nx - 0.84 * ny;
        float rim = max(0, 1 - t / 0.17);
        float beam = max(0, 1 - abs(t - 0.235) / 0.21);
        float peak = max(0, 1 - abs(ux + 0.56*key) * 1.35);
        float sparkle = key*key*(0.25 + 0.75*peak*peak);
        float highlight = fresnel * falloff + rim*rim*(0.15+0.78*sparkle)
          + beam*beam*(0.055 + 0.36*max(0,-key))*(0.35+0.65*peak);
        float shoulder = 1 - falloff*(1-rim)*(0.11 + 0.19*max(0,key))
          + 0.22*falloff*peak*peak;
  float3 reflected = tex2D(backdrop,0.5 + (p + n * __BEVEL__ * (1.32-2*t)) / source).rgb;
  rgb += (reflected-0.76*rgb)*saturate(1-t/0.62)*(0.075+0.13*peak);
  highlight += nearPointer * falloff * 0.13;
  return float4(saturate(lerp(rgb*shoulder,1.0,highlight)),1);
}
