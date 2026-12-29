import http from "node:http";
import path from "node:path";
import fs from "node:fs/promises";
import { execFile } from "node:child_process";
import { promisify } from "node:util";
import { timingSafeEqual } from "node:crypto";
import { fileURLToPath } from "node:url";
const launch=promisify(execFile);
const allowed = new Set("pdf doc docx xls xlsx ppt pptx odt ods odp rtf txt md csv tsv json xml yaml yml jpg jpeg png webp gif heic tiff svg bmp mp3 m4a wav flac mp4 mov mkv epub numbers pages key typ tex ics ifb vcf vcard eml msg mdx log rst org conf ini toml srt vtt xlsb pps ppsx wps et dps jpg2 jp2 j2k tif heif avif ico icns dng raf cr2 cr3 nef arw orf rw2 psd psb aac aiff aif alac caf ogg opus m4b m4v avi webm mpg mpeg mobi azw azw3 cbz cbr".split(" "));
function within(root, target) {
  const rel=path.relative(root,target);
  return rel==="" || (!path.isAbsolute(rel) && rel!==".." && !rel.startsWith(".."+path.sep));
}
export async function plan(body) {
  if (!body || !["open-default","reveal-finder"].includes(body.action)) throw Error("Unsupported action.");
  for (const k of ["directory","path"]) if (typeof body[k]!=="string" || !body[k] || body[k].includes("\0") || body[k].length>4096) throw Error("Invalid path.");
  if (!path.isAbsolute(body.directory)) throw Error("Select a local project first.");
  const root=await fs.realpath(body.directory);
  if (!(await fs.stat(root)).isDirectory()) throw Error("Invalid project folder.");
  const candidate=path.resolve(body.directory,body.path);
  if (!within(path.resolve(body.directory),candidate)) throw Error("Path outside current project.");
  const target=await fs.realpath(candidate);
  if (!within(root,target)) throw Error("Link points outside current project.");
  const stat=await fs.stat(target);
  if (body.action==="reveal-finder") return ["-R",target];
  if (stat.isDirectory()) {
    if (path.extname(target)) throw Error("Opening app bundles or packaged directories is blocked. Use Reveal in Finder.");
    return ["-a","Finder",target];
  }
  if (!stat.isFile() || !allowed.has(path.extname(target).slice(1).toLowerCase()) || (stat.mode & 0o111)) throw Error("Only non-executable document and media files can be opened. Use Reveal in Finder for other files.");
  return [target];
}
function json(res,status,body) {res.writeHead(status,{"Content-Type":"application/json","Cache-Control":"no-store"});res.end(JSON.stringify(body));}
function auth(header, token) {const a=Buffer.from(header||""), b=Buffer.from("Bearer "+token); return a.length===b.length && timingSafeEqual(a,b);}
export function createServer({token,runner=async args=>{await launch("/usr/bin/open",args,{timeout:5000});}}) {
  return http.createServer(async(req,res)=>{
    if (!auth(req.headers.authorization,token)) return json(res,401,{error:"Unauthorized"});
    if (req.method==="GET" && req.url==="/health") return json(res,200,{ok:true});
    if (req.method!=="POST" || req.url!=="/action") return json(res,404,{error:"Not found"});
    if (process.platform!=="darwin") return json(res,400,{error:"macOS only."});
    try {
      let raw="";
      for await (const chunk of req) {raw+=chunk;if(raw.length>16000) return json(res,413,{error:"Request too large"});}
      const args=await plan(JSON.parse(raw));
      await runner(args);
      json(res,200,{ok:true});
    } catch(e) {json(res,400,{ok:false,error:e.message||"Unable to open file."});}
  });
}
if (process.argv[1] && path.resolve(process.argv[1])===fileURLToPath(import.meta.url)) {
  const port=Number(process.env.OPENCHAMBER_SERVICE_PORT),token=process.env.OPENCHAMBER_SERVICE_TOKEN;
  if (!Number.isInteger(port)||port<1||port>65535||!token) process.exit(1);
  const server=createServer({token});
  server.listen(port,"127.0.0.1");
  process.on("SIGTERM",()=>server.close(()=>process.exit(0)));
}
