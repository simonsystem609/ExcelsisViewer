const assert=require("node:assert/strict");
const fs=require("node:fs/promises");
const os=require("node:os");
const path=require("node:path");
const crypto=require("node:crypto");
const {createPdfDesktop}=require("../pdf-desktop.cjs");

async function test() {
  const root=await fs.mkdtemp(path.join(os.tmpdir(),"excelsis-pdf-desktop-test-"));
  const file=path.join(root,"Drawing.pdf"),pdf=Buffer.from("%PDF-1.7\n");
  const pixels=Buffer.from("iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAACklEQVR4nGNgAAIAAAUAAen63NgAAAAASUVORK5CYII=","base64");
  await fs.writeFile(file,pdf);
  let current=null,serial=20,pendingCut=false,focused=true;
  const object={kind:"shape",shape:"rectangle",x:0,y:0,width:72,height:36,color:"#112233",strokeWidth:1};
  const image={
    isEmpty:()=>false,getSize:()=>({width:1,height:1}),toPNG:()=>pixels,toBitmap:()=>Buffer.from([1,2,3,4]),
  };
  const secret=crypto.randomBytes(32);
  const safeStorage={
    isAsyncEncryptionAvailable:async()=>true,
    async encryptStringAsync(value) {
      const nonce=crypto.randomBytes(12),cipher=crypto.createCipheriv("aes-256-gcm",secret,nonce);
      const ciphertext=Buffer.concat([cipher.update(value,"utf8"),cipher.final()]);
      return Buffer.concat([nonce,cipher.getAuthTag(),ciphertext]);
    },
    async decryptStringAsync(value) {
      const decipher=crypto.createDecipheriv("aes-256-gcm",secret,value.subarray(0,12));
      decipher.setAuthTag(value.subarray(12,28));
      return Buffer.concat([decipher.update(value.subarray(28)),decipher.final()]).toString("utf8");
    },
  };
  const sender={id:44,isDestroyed:()=>false,isFocused:()=>focused,once(){}};
  const event={sender};
  const host=createPdfDesktop({
    app:{getPath:()=>root},dialog:{showOpenDialog:async()=>({filePaths:[root]})},
    clipboard:{readImage:()=>current||{isEmpty:()=>true},writeImage:value=>{current=value;serial++;}},
    nativeImage:{createFromBuffer:()=>image},safeStorage,sequence:async()=>serial,canUseClipboard:()=>!pendingCut,
    requirePath:(_event,input)=>{assert.equal(input,file);return file;},grantPath:(owner,input)=>{assert.equal(input,file);assert.equal(owner,44);},
    openFile:(_event,input,page)=>{assert.equal(page,1);return input;},
  });
  assert.equal(await host.paste(event),null);
  await host.copy(event,pixels,[object]);
  assert.equal((await host.paste(event)).objects[0].width,72);
  serial++;
  assert.equal((await host.paste(event)).objects,null,"Another app copied an identical image");
  pendingCut=true;
  await assert.rejects(host.copy(event,pixels,[object]),/pending File Cut/);
  pendingCut=false;
  focused=false;
  await assert.rejects(host.paste(event),/Focus/);
  focused=true;
  const scan=await host.search(event,"begin");
  assert.equal(scan.files.length,1);
  const id=scan.files[0].id;
  assert.deepEqual(Buffer.from(await host.search(event,"read",id)),pdf);
  assert.equal(await host.search(event,"open",id,1),file);
  await assert.rejects(host.search(event,"read","C:/other.pdf"),/expired/);
  const digest=crypto.createHash("sha256").update(pdf).digest("hex");
  await host.recovery(event,"write",file,{digest,pdf});
  assert.equal((await host.recovery(event,"read",file)).digest,digest);
  const [journal]=await fs.readdir(path.join(root,"PdfRecovery"));
  const bytes=await fs.readFile(path.join(root,"PdfRecovery",journal));
  assert(!bytes.includes(Buffer.from("%PDF")));
  await host.recovery(event,"retire",file);
  assert.equal(await host.recovery(event,"read",file),null);
  console.log("PDF clipboard sequence, File Cut guard, scoped folder results and encrypted recovery journal passed.");
}
test().catch(error=>{console.error(error);process.exitCode=1;});
