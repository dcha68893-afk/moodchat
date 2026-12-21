'use strict';
module.exports={async up(q,S){
  const stk=await q.describeTable('stk_transactions').catch(()=>null);
  if(stk&&stk.payer_user_id)await q.changeColumn('stk_transactions','payer_user_id',{type:S.INTEGER,allowNull:true});
  const air=await q.describeTable('airtime_transactions').catch(()=>null);
  if(air&&air.user_id)await q.changeColumn('airtime_transactions','user_id',{type:S.INTEGER,allowNull:true});
},async down(q,S){
  // Existing guest rows must be resolved before rolling back to NOT NULL.
  const [a]=await q.sequelize.query("SELECT COUNT(*)::int AS n FROM airtime_transactions WHERE user_id IS NULL");
  const [b]=await q.sequelize.query("SELECT COUNT(*)::int AS n FROM stk_transactions WHERE payer_user_id IS NULL");
  if(Number(a?.[0]?.n||0)||Number(b?.[0]?.n||0))throw new Error('Cannot restore NOT NULL while guest transactions exist.');
  await q.changeColumn('airtime_transactions','user_id',{type:S.INTEGER,allowNull:false});
  await q.changeColumn('stk_transactions','payer_user_id',{type:S.INTEGER,allowNull:false});
}};