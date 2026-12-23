package com.necpra.agent;
import android.app.Activity; import android.content.*; import android.os.*; import android.provider.Settings;
import android.widget.*; import android.view.View;

public class Main extends Activity {
 static final String EXAMPLE="{\n \"saf-1gb-1h\": {\"code\":\"*180*5#\",\"success\":\"submitted successfully\",\"steps\":[[\"Sell Data Bundles\",\"2\"],[\"customer number\",\"{phone}\"],[\"1:Sh20=1GB,1hr\",\"1\"],[\"Select payment mode\",\"1\"]]},\n \"saf-250mb-24h\": {\"code\":\"*180*5#\",\"success\":\"submitted successfully\",\"steps\":[[\"Sell Data Bundles\",\"2\"],[\"customer number\",\"{phone}\"],[\"2:Sh20=250MB,24hr\",\"2\"],[\"Select payment mode\",\"1\"]]},\n \"saf-750mb-50sms-24h\": {\"code\":\"*180*5#\",\"success\":\"submitted successfully\",\"steps\":[[\"Sell Data Bundles\",\"2\"],[\"customer number\",\"{phone}\"],[\"3:Sh50=750MB+50SMS,24hr\",\"3\"],[\"Select payment mode\",\"1\"]]},\n \"saf-400mb-7d\": {\"code\":\"*180*5#\",\"success\":\"submitted successfully\",\"steps\":[[\"Sell Data Bundles\",\"2\"],[\"customer number\",\"{phone}\"],[\"4:Sh50=400MB,7days\",\"4\"],[\"Select payment mode\",\"1\"]]},\n \"saf-1-5gb-24h\": {\"code\":\"*180*5#\",\"success\":\"submitted successfully\",\"steps\":[[\"Sell Data Bundles\",\"2\"],[\"customer number\",\"{phone}\"],[\"5:Sh99=1.5GB,24hr\",\"5\"],[\"Select payment mode\",\"1\"]]},\n \"saf-1gb-midnight\": {\"code\":\"*180*5#\",\"success\":\"submitted successfully\",\"steps\":[[\"Sell Data Bundles\",\"2\"],[\"customer number\",\"{phone}\"],[\"6:Sh55=1GB till midnight\",\"6\"],[\"Select payment mode\",\"1\"]]},\n \"saf-1-5gb-3h\": {\"code\":\"*180*5#\",\"success\":\"submitted successfully\",\"steps\":[[\"Sell Data Bundles\",\"2\"],[\"customer number\",\"{phone}\"],[\"7:Sh50=1.5GB,3hr\",\"7\"],[\"Select payment mode\",\"1\"]]}\n}";
 SharedPreferences p; EditText token,pin,flows,test;
 @Override public void onCreate(Bundle b){super.onCreate(b);p=getSharedPreferences("agent",0);
  LinearLayout l=new LinearLayout(this);l.setOrientation(1);l.setPadding(32,32,32,32);ScrollView s=new ScrollView(this);s.addView(l);
  token=field(l,"Worker token (same as Render)","");pin=field(l,"PIN, only if a menu asks for {pin}","");pin.setInputType(129);
  flows=field(l,"Menu steps per bundle (JSON)",p.getString("flows3",EXAMPLE));
  test=field(l,"Test: bundle-id then phone, e.g. saf-250mb-24h 0712345678","");
  button(l,"Save",new View.OnClickListener(){public void onClick(View v){save();}});
  button(l,"Allow phone calls",new View.OnClickListener(){public void onClick(View v){requestPermissions(new String[]{"android.permission.CALL_PHONE"},1);}});
  button(l,"Turn on agent (Accessibility)",new View.OnClickListener(){public void onClick(View v){startActivity(new Intent(Settings.ACTION_ACCESSIBILITY_SETTINGS));}});
  button(l,"Test run (stops before last step)",new View.OnClickListener(){public void onClick(View v){save();p.edit().putString("test",test.getText().toString().trim()).apply();toast("Test starts within 20 seconds");}});
  button(l,"Start automatic orders",new View.OnClickListener(){public void onClick(View v){save();if(flows.getText().toString().contains("\"success\":\"\"")){toast("Not started: fill in the success words for every bundle first");return;}p.edit().putBoolean("auto",true).apply();toast("Automatic ON");}});
  button(l,"STOP",new View.OnClickListener(){public void onClick(View v){p.edit().putBoolean("auto",false).remove("test").apply();toast("Stopped");}});
  final TextView log=new TextView(this);l.addView(log);
  final Handler h=new Handler();h.post(new Runnable(){public void run(){log.setText(p.getString("log",""));h.postDelayed(this,2000);}});
  setContentView(s);}
 EditText field(LinearLayout l,String label,String value){TextView t=new TextView(this);t.setText(label);l.addView(t);EditText e=new EditText(this);e.setText(value);l.addView(e);return e;}
 void button(LinearLayout l,String label,View.OnClickListener c){Button b=new Button(this);b.setText(label);b.setOnClickListener(c);l.addView(b);}
 void toast(String s){Toast.makeText(this,s,Toast.LENGTH_LONG).show();}
 void save(){try{new org.json.JSONObject(flows.getText().toString());
   SharedPreferences.Editor e=p.edit().putString("flows3",flows.getText().toString());
   if(token.length()>0)e.putString("token",Vault.seal(token.getText().toString().trim()));
   if(pin.length()>0)e.putString("pin",Vault.seal(pin.getText().toString().trim()));
   e.apply();token.setText("");pin.setText("");toast("Saved");
  }catch(Exception x){toast("Not saved: "+x.getMessage());}}
}
