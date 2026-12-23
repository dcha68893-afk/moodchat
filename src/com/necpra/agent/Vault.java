package com.necpra.agent;
import android.security.keystore.*; import android.util.Base64; import java.security.*; import javax.crypto.*; import javax.crypto.spec.GCMParameterSpec;
/** Token and PIN are encrypted with a key that never leaves this phone. */
final class Vault {
 static SecretKey key() throws Exception{KeyStore s=KeyStore.getInstance("AndroidKeyStore");s.load(null);
  if(s.containsAlias("agent"))return(SecretKey)s.getKey("agent",null);
  KeyGenerator g=KeyGenerator.getInstance("AES","AndroidKeyStore");
  g.init(new KeyGenParameterSpec.Builder("agent",3).setBlockModes("GCM").setEncryptionPaddings("NoPadding").build());return g.generateKey();}
 static String seal(String v)throws Exception{Cipher c=Cipher.getInstance("AES/GCM/NoPadding");c.init(1,key());
  return Base64.encodeToString(c.getIV(),2)+"."+Base64.encodeToString(c.doFinal(v.getBytes("UTF-8")),2);}
 static String open(String v){try{String[] a=v.split("\\.");Cipher c=Cipher.getInstance("AES/GCM/NoPadding");c.init(2,key(),new GCMParameterSpec(128,Base64.decode(a[0],2)));
  return new String(c.doFinal(Base64.decode(a[1],2)),"UTF-8");}catch(Exception e){return "";}}
}
