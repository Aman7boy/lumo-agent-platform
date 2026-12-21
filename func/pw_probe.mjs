import {firefox} from "playwright";
const b=await firefox.launch({headless:true});
const pg=await b.newPage();
await pg.goto("data:text/html,<title>FF1</title><h1>FirefoxWorks</h1>",{waitUntil:"domcontentloaded",timeout:20000});
console.log("TITLE="+await pg.title());
console.log("TEXT="+await pg.locator("h1").innerText());
const buf=await pg.screenshot(); console.log("PNG_BYTES="+buf.length);
await b.close(); console.log("FIREFOX_OK");