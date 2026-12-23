package com.necpra.agent;
import android.accessibilityservice.AccessibilityService; import android.content.*; import android.net.Uri; import android.os.*;
import android.view.accessibility.*; import java.io.*; import java.net.*; import java.util.*; import org.json.*;

/** One order at a time. An order that was ever dialled is NEVER dialled again. */
public class Agent extends AccessibilityService {
 static final String API="https://nexorah-xnv6.onrender.com/api/airtime/worker/", WORKER="necpra-auto-1";
 final Handler main=new Handler(Looper.getMainLooper()); SharedPreferences p;
 JSONObject flow; String id,phone,amount,last=""; int step; boolean testing,busy,alive;

 @Override protected void onServiceConnected(){p=getSharedPreferences("agent",0);alive=true;
  // Restarted in the middle of an order: we cannot know the outcome, so send it for review.
  String open=p.getString("open","");if(open.length()>0)queue(open,"uncertain","Agent restarted during this order");
  main.post(tick);}
 @Override public void onDestroy(){alive=false;main.removeCallbacks(tick);super.onDestroy();}
 @Override public void onInterrupt(){}

 final Runnable tick=new Runnable(){public void run(){if(!alive)return;main.postDelayed(this,20000);
  if(flow!=null||busy)return;
  String t=p.getString("test","");
  if(t.length()>0){p.edit().remove("test").apply();String[] a=t.split("\\s+");
   if(a.length==2)start("TEST",a[0],a[1],"20",true);else log("Test needs: bundle-id phone");return;}
  if(!p.getBoolean("auto",false)&&p.getString("result","").length()==0)return;
  busy=true;new Thread(new Runnable(){public void run(){poll();}}).start();}};

 void poll(){try{
   String pending=p.getString("result","");
   if(pending.length()>0){String code=post("result",new JSONObject(pending))[0];
    // 200 = saved; 403/404/409 can never succeed (order already closed): drop. Anything else: retry later.
    if(code.matches("200|403|404|409")){p.edit().remove("result").apply();if(!code.equals("200"))log("Result refused ("+code+"): check this order in admin");}
    return;}
   if(!p.getBoolean("auto",false))return;
   String[] r=post("claim",new JSONObject().put("workerId",WORKER));
   if(!r[0].equals("200")){if(!r[0].equals("204"))log("Claim failed: HTTP "+r[0]);return;}
   final JSONObject o=new JSONObject(r[1]).getJSONObject("data").getJSONObject("transaction");
   final String oid=o.getString("id");
   if(p.getStringSet("done",new HashSet<String>()).contains(oid)){queue(oid,"uncertain","Already dialled once");return;}
   main.post(new Runnable(){public void run(){start(oid,o.isNull("sku")?"airtime":o.optString("sku"),
     "0"+o.optString("recipientPhone").replaceAll("^\\+?254",""),String.valueOf((long)o.optDouble("faceValue")),false);}});
  }catch(Exception e){log("Network: "+e.getMessage());}finally{main.post(new Runnable(){public void run(){busy=false;}});}}

 void start(String oid,String sku,String to,String amt,boolean test){try{
   JSONObject f=new JSONObject(p.getString("flows3",Main.EXAMPLE)).optJSONObject(sku);
   if(f==null||(!test&&f.getString("success").trim().length()==0)||f.getJSONArray("steps").length()==0){
    log("No menu steps for "+sku);if(!test)queue(oid,"failed","No menu steps configured for "+sku);return;}
   if(checkSelfPermission("android.permission.CALL_PHONE")!=0){log("Phone permission missing");if(!test)queue(oid,"failed","Phone permission missing");return;}
   flow=f;id=oid;phone=to;amount=amt;testing=test;step=0;last="";
   if(!test){Set<String> d=new HashSet<String>(p.getStringSet("done",new HashSet<String>()));d.add(oid);p.edit().putStringSet("done",d).putString("open",oid).commit();}
   log((test?"TEST ":"Order ")+sku+" to "+to);
   startActivity(new Intent(Intent.ACTION_CALL,Uri.parse("tel:"+Uri.encode(f.getString("code")))).addFlags(Intent.FLAG_ACTIVITY_NEW_TASK));
   final String mine=oid;main.postDelayed(new Runnable(){public void run(){if(flow!=null&&mine.equals(id))finish("uncertain","Timed out at step "+(step+1));}},120000);
  }catch(Exception e){log("Start: "+e.getMessage());if(flow!=null)finish("uncertain",e.getMessage());}}

 @Override public void onAccessibilityEvent(AccessibilityEvent ev){
  if(flow==null)return;AccessibilityNodeInfo root=getRootInActiveWindow();
  if(root==null||!"com.android.phone".contentEquals(root.getPackageName()))return;
  List<AccessibilityNodeInfo> all=new ArrayList<AccessibilityNodeInfo>();walk(root,all);
  AccessibilityNodeInfo input=null,send=null,cancel=null;StringBuilder sb=new StringBuilder();
  for(AccessibilityNodeInfo n:all){String c=String.valueOf(n.getClassName()),t=n.getText()==null?"":n.getText().toString();
   if(c.endsWith("EditText"))input=n;
   else if(c.endsWith("Button")){if(t.matches("(?i)send|ok|reply|tuma|sawa"))send=n;if(t.matches("(?i)cancel|ghairi"))cancel=n;}
   else sb.append(t).append(' ');}
  String screen=sb.toString().trim();
  if(screen.length()==0||screen.equals(last)||send==null||screen.toLowerCase().contains("running"))return;
  last=screen;JSONArray steps=flow.optJSONArray("steps");
  log("Screen: "+screen);
  if(screen.toLowerCase().contains("insufficient airtime")){ // nothing was bought: stop so later orders are not failed too
   p.edit().putBoolean("auto",false).apply();
   (cancel!=null?cancel:send).performAction(AccessibilityNodeInfo.ACTION_CLICK);finish("failed","Agent line has insufficient airtime");return;}
  String words=flow.optString("success").trim().toLowerCase();
  boolean ok=step==steps.length()&&words.length()>0&&screen.toLowerCase().contains(words)&&screen.contains(phone);
  if(input==null||ok){ // final message
   send.performAction(AccessibilityNodeInfo.ACTION_CLICK);finish(ok?"delivered":"uncertain",screen);return;}
  JSONArray s=steps.optJSONArray(step);
  boolean expected=s!=null&&s.optString(0).length()>0&&screen.toLowerCase().contains(s.optString(0).toLowerCase());
  if(!expected||(testing&&step==steps.length()-1)){
   if(cancel!=null)cancel.performAction(AccessibilityNodeInfo.ACTION_CLICK);
   // Nothing was confirmed yet unless every step had already been sent.
   finish(step<steps.length()?"failed":"uncertain",(expected?"Test stopped before last step: ":"Unexpected menu: ")+screen);return;}
  Bundle a=new Bundle();a.putCharSequence(AccessibilityNodeInfo.ACTION_ARGUMENT_SET_TEXT_CHARSEQUENCE,
    s.optString(1).replace("{phone}",phone).replace("{amount}",amount).replace("{pin}",Vault.open(p.getString("pin",""))));
  if(!input.performAction(AccessibilityNodeInfo.ACTION_SET_TEXT,a)){finish("failed","Could not type reply");return;}
  step++;send.performAction(AccessibilityNodeInfo.ACTION_CLICK);}

 void walk(AccessibilityNodeInfo n,List<AccessibilityNodeInfo> out){if(n==null)return;out.add(n);for(int i=0;i<n.getChildCount();i++)walk(n.getChild(i),out);}
 void finish(String outcome,String proof){log(outcome.toUpperCase()+": "+proof);flow=null;if(!testing)queue(id,outcome,proof);}
 void queue(String oid,String outcome,String proof){try{p.edit().remove("open").putString("result",new JSONObject()
   .put("transactionId",oid).put("workerId",WORKER).put("outcome",outcome).put("ussdConfirmation",proof).toString()).commit();}catch(JSONException ignored){}}
 void log(String s){String old=p.getString("log","");String n=s+"\n"+old;p.edit().putString("log",n.substring(0,Math.min(n.length(),3000))).apply();}

 String[] post(String path,JSONObject body)throws IOException{
  HttpURLConnection c=(HttpURLConnection)new URL(API+path).openConnection();
  try{c.setConnectTimeout(20000);c.setReadTimeout(30000);c.setInstanceFollowRedirects(false);c.setDoOutput(true);
   c.setRequestProperty("Content-Type","application/json");c.setRequestProperty("X-Bingwa-Worker-Token",Vault.open(p.getString("token","")));
   c.getOutputStream().write(body.toString().getBytes("UTF-8"));int code=c.getResponseCode();String text="";
   if(code==200){Scanner s=new Scanner(c.getInputStream(),"UTF-8").useDelimiter("\\A");text=s.hasNext()?s.next():"";}
   return new String[]{String.valueOf(code),text};}finally{c.disconnect();}}
}
