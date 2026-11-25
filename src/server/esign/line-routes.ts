import { NextResponse } from "next/server";
import type { Session } from "../types";
import { cookie, lineCookie, privateHeaders } from "../line/login-routes";
import { canonicalCallback, LineIdentityError, lineIdentityFailure, lineIdentity } from "./line-identity";

export const ESIGN_LINE_COOKIES = {
  handle:"condola_esign_line_flow",browser:"condola_esign_line_browser",csrf:"condola_esign_line_csrf",verifier:"condola_esign_line_pkce",
} as const;
export function createEsignLineHandlers(flow = lineIdentity, origin = () => process.env.ESIGN_LINE_CALLBACK_ORIGIN) {
  const clear = (res: NextResponse) => {
    for (const name of Object.values(ESIGN_LINE_COOKIES)) res.cookies.set(name,"",{secure:true,httpOnly:true,sameSite:"lax",path:"/",maxAge:0});
    return res;
  };
  const failure = (error: unknown) => {
    const safe=lineIdentityFailure(error);
    return NextResponse.json({error:safe.key},{status:safe.off?404:400,headers:privateHeaders});
  };
  function canonical(request: Request) {
    const callback=canonicalCallback(origin());
    if(new URL(request.url).origin!==new URL(callback).origin)throw new LineIdentityError();
  }
  return {
    async start(request: Request, session: Session) {
      try {
        canonical(request);
        if(request.headers.get("origin")!==new URL(canonicalCallback(origin())).origin)throw new LineIdentityError();
        if(!request.headers.get("content-type")?.startsWith("application/json"))throw new LineIdentityError();
        const raw=await request.text();
        if(raw.length>1024)throw new LineIdentityError();
        const body: unknown=JSON.parse(raw);
        if(!body || typeof body!=="object" || Array.isArray(body))throw new LineIdentityError();
        const data=body as Record<string,unknown>;
        if(Object.keys(data).some(k=>!['caseId','versionId'].includes(k)) || typeof data.caseId!=="string" || typeof data.versionId!=="string")throw new LineIdentityError();
        const result=await flow.start(session,{caseId:data.caseId,versionId:data.versionId});
        const res=NextResponse.json({url:result.url},{headers:privateHeaders});
        for(const [key,name] of Object.entries(ESIGN_LINE_COOKIES))lineCookie(res,name,result[key as keyof typeof ESIGN_LINE_COOKIES]);
        return res;
      }catch(error){return failure(error);}
    },
    async callback(request: Request, session: Session) {
      try {
        canonical(request);
        const url=new URL(request.url);
        for(const key of ['state','code','error'])if(url.searchParams.getAll(key).length>1)throw new LineIdentityError();
        const values=Object.fromEntries(Object.entries(ESIGN_LINE_COOKIES).map(([key,name])=>[key,cookie(request,name)??''])) as Record<keyof typeof ESIGN_LINE_COOKIES,string>;
        const result=await flow.callback(session,{...values,state:url.searchParams.get('state')??'',code:url.searchParams.get('code')??undefined,error:url.searchParams.get('error')??undefined});
        // Server-derived destination only. No request host and no arbitrary return URL.
        if(!/^\/(?:t\/lease|o\/leases\/[0-9a-f-]+\/esign)$/.test(result.next))throw new LineIdentityError();
        const res=new NextResponse(null,{status:303,headers:{...privateHeaders,Location:result.next}});
        return clear(res);
      }catch(error){return clear(failure(error));}
    },
  };
}
export const esignLineHandlers=createEsignLineHandlers();
