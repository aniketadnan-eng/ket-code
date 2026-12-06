// KetCode V5 — MCP stdio client tests (vitest): a fake MCP server speaks the protocol over
// newline-delimited JSON-RPC; temp dirs only; short timeouts keep the suite fast.
import { describe, expect, it } from "vitest";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { McpClient } from "../electron/mcp.cjs";

const tmp = () => fs.mkdtempSync(path.join(os.tmpdir(), "ket-mcp-"));
const node = process.execPath;

/** Writes a fake MCP server script with the requested behaviours. */
function makeServer(dir, kind) {
  const file = path.join(dir, `server-${kind}.cjs`);
  const scripts = {
    ok: `
      let buf="";
      process.stdin.on("data",(d)=>{buf+=d;let i;while((i=buf.indexOf("\\n"))>=0){const line=buf.slice(0,i).trim();buf=buf.slice(i+1);if(!line)continue;handle(JSON.parse(line))}});
      function send(m){process.stdout.write(JSON.stringify(m)+"\\n")}
      function handle(m){
        if(m.method==="initialize")send({jsonrpc:"2.0",id:m.id,result:{protocolVersion:"2024-11-05",capabilities:{},serverInfo:{name:"fake",version:"1"}}});
        else if(m.method==="tools/list")send({jsonrpc:"2.0",id:m.id,result:{tools:[{name:"echo",description:"echoes",inputSchema:{type:"object"}}],nextCursor:null}});
        else if(m.method==="tools/list:page2"){}
        else if(m.method==="tools/call"){
          if(m.params.name==="boom")send({jsonrpc:"2.0",id:m.id,result:{content:[{type:"text",text:"exploded"}],isError:true}});
          else send({jsonrpc:"2.0",id:m.id,result:{content:[{type:"text",text:"you said "+(m.params.arguments&&m.params.arguments.text||"")}]}})}
        else if(m.id!=null)send({jsonrpc:"2.0",id:m.id,error:{code:-32601,message:"no such method"}});
      }
      process.stdin.resume();
    `,
    banner: `
      process.stdout.write("hello banner line\\n");
      ${`let buf="";process.stdin.on("data",(d)=>{buf+=d;let i;while((i=buf.indexOf("\\n"))>=0){const line=buf.slice(0,i).trim();buf=buf.slice(i+1);if(!line)continue;handle(JSON.parse(line))}});
      function send(m){process.stdout.write(JSON.stringify(m)+"\\n")}
      function handle(m){if(m.method==="initialize")send({jsonrpc:"2.0",id:m.id,result:{}});else send({jsonrpc:"2.0",id:m.id,result:{tools:[]}})}
      process.stdin.resume();`}
    `,
    paginated: `
      let buf="";process.stdin.on("data",(d)=>{buf+=d;let i;while((i=buf.indexOf("\\n"))>=0){const line=buf.slice(0,i).trim();buf=buf.slice(i+1);if(!line)continue;handle(JSON.parse(line))}});
      function send(m){process.stdout.write(JSON.stringify(m)+"\\n")}
      function handle(m){
        if(m.method==="initialize")send({jsonrpc:"2.0",id:m.id,result:{}});
        else if(m.method==="tools/list"){
          const page=m.params&&m.params.cursor==="2"
            ?{tools:[{name:"t3",inputSchema:{}}],nextCursor:null}
            :{tools:[{name:"t1",inputSchema:{}},{name:"t2",inputSchema:{}}],nextCursor:"2"};
          send({jsonrpc:"2.0",id:m.id,result:page});
        } else send({jsonrpc:"2.0",id:m.id,result:{}});
      }
      process.stdin.resume();
    `,
    slow: `
      let buf="";process.stdin.on("data",(d)=>{buf+=d;let i;while((i=buf.indexOf("\\n"))>=0){const line=buf.slice(0,i).trim();buf=buf.slice(i+1);if(!line)continue;handle(JSON.parse(line))}});
      function send(m){process.stdout.write(JSON.stringify(m)+"\\n")}
      function handle(m){
        if(m.method==="initialize")send({jsonrpc:"2.0",id:m.id,result:{}});
        else if(m.method==="tools/call")setTimeout(()=>send({jsonrpc:"2.0",id:m.id,result:{content:[]}}),10000);
        else if(m.id!=null)send({jsonrpc:"2.0",id:m.id,result:{}});
      }
      process.stdin.resume();
    `,
    crash: `
      let buf="";process.stdin.on("data",(d)=>{buf+=d;let i;while((i=buf.indexOf("\\n"))>=0){const line=buf.slice(0,i).trim();buf=buf.slice(i+1);if(!line)continue;handle(JSON.parse(line))}});
      function send(m){process.stdout.write(JSON.stringify(m)+"\\n")}
      function handle(m){
        if(m.method==="initialize")send({jsonrpc:"2.0",id:m.id,result:{}});
        else if(m.method==="tools/list"){send({jsonrpc:"2.0",id:m.id,result:{tools:[]}});setTimeout(()=>process.exit(3),100);}
        // a tools/call stays pending: the server exits without answering it
      }
      process.stdin.resume();
    `,
  };
  fs.writeFileSync(file, scripts[kind], "utf8");
  return file;
}

describe("McpClient", () => {
  it("handshakes, lists tools (with pagination) and calls them", async () => {
    const dir = tmp();
    const client = new McpClient({ name: "fake", command: node, args: [makeServer(dir, "ok")], timeoutMs: 3000 });
    await client.start();
    const tools = await client.listTools();
    expect(tools.map((t) => t.name)).toEqual(["echo"]);
    const r = await client.callTool("echo", { text: "hi" });
    expect(r.isError).toBe(false);
    expect(McpClient.textOf(r)).toBe("you said hi");
    const bad = await client.callTool("boom", {});
    expect(bad.isError).toBe(true);
    expect(McpClient.textOf(bad)).toBe("exploded");
    await client.stop();
  }, 15000);

  it("ignores non-JSON banner lines on stdout", async () => {
    const dir = tmp();
    const client = new McpClient({ name: "banner", command: node, args: [makeServer(dir, "banner")], timeoutMs: 3000 });
    await client.start();
    const tools = await client.listTools();
    expect(Array.isArray(tools)).toBe(true);
    await client.stop();
  }, 15000);

  it("follows pagination cursors", async () => {
    const dir = tmp();
    const client = new McpClient({ name: "paged", command: node, args: [makeServer(dir, "paginated")], timeoutMs: 3000 });
    await client.start();
    expect((await client.listTools()).map((t) => t.name)).toEqual(["t1", "t2", "t3"]);
    await client.stop();
  }, 15000);

  it("times out a hung tool call with a clear error", async () => {
    const dir = tmp();
    const client = new McpClient({ name: "slow", command: node, args: [makeServer(dir, "slow")], timeoutMs: 3000 });
    await client.start();
    await expect(client.callTool("slow", {}, 400)).rejects.toThrow(/timed out/);
    await client.stop();
  }, 15000);

  it("rejects pending requests and emits exit when the server dies", async () => {
    const dir = tmp();
    const client = new McpClient({ name: "crash", command: node, args: [makeServer(dir, "crash")], timeoutMs: 3000 });
    const exited = new Promise((r) => client.on("exit", r));
    await client.start();
    await client.listTools();
    const p = client.callTool("boom", { x: 1 }).catch((e) => e);
    const err = await p;
    await exited;
    expect(err).toBeInstanceOf(Error);
    await client.stop(); // safe to call after exit
  }, 15000);

  it("surfaces ENOENT as a rejected start()", async () => {
    const client = new McpClient({ name: "missing", command: "definitely-not-a-real-binary-xyz", args: [], timeoutMs: 3000 });
    await expect(client.start()).rejects.toThrow(/definitely-not-a-real-binary-xyz|ENOENT|spawn/i);
  }, 15000);

  it("start() is idempotent and stop() is safe twice", async () => {
    const dir = tmp();
    const client = new McpClient({ name: "fake", command: node, args: [makeServer(dir, "ok")], timeoutMs: 3000 });
    await client.start();
    await client.start();
    await client.stop();
    await client.stop();
    expect(true).toBe(true);
  }, 15000);
});
