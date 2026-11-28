import type { R3moMessage } from '../i18n/lanes/brand-v3-r3mo';
/** UI may send a decimal amount through this pure mapper; the write contract itself is integer minor units. */
export function parseR3moAmount(raw: string, minorUnit: number): {ok:true;amountMinor:string}|{ok:false;code:string;message?:R3moMessage} {
 if(!Number.isInteger(minorUnit)||minorUnit<0||minorUnit>4) return {ok:false,code:'invalid_currency'};
 const value=raw.trim();
 if(!value) return {ok:false,code:'required',message:{key:'amountRequired'}};
 if(!/^\d+(?:\.\d+)?$/.test(value)||!/[1-9]/.test(value)) return {ok:false,code:'positive',message:{key:'amountPositive'}};
 const [whole,part='']=value.split('.');
 if(part.length>minorUnit) return {ok:false,code:'precision',message:minorUnit===0?{key:'noDecimals'}:{key:'decimals',params:{n:minorUnit}}};
 const amount=BigInt(whole+part.padEnd(minorUnit,'0'));
 if(amount>BigInt('1000000000000000')) return {ok:false,code:'amount_limit'};
 return {ok:true,amountMinor:amount.toString()};
}
