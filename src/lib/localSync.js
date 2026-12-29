import Database from "@tauri-apps/plugin-sql";
import { isTauri } from "@tauri-apps/api/core";

import { supabase } from "@/lib/supabaseClient";

const WEB = !isTauri();

let dbPromise;
let syncRunning = false;

function getDB() {
  if (!dbPromise) dbPromise = Database.load("sqlite:lounge-local.db");
  return dbPromise;
}

async function getMeta(db, key, fallback = {}) {
  const rows = await db.select(
    "SELECT value FROM sync_meta WHERE key = ?",
    [key]
  );
  try {
    return rows[0]?.value ? JSON.parse(rows[0].value) : fallback;
  } catch {
    return fallback;
  }
}

async function setMeta(db, key, value) {
  await db.execute(
    "INSERT OR REPLACE INTO sync_meta (key, value) VALUES (?, ?)",
    [key, JSON.stringify(value)]
  );
}

export async function pullFromCloud() {
  if (WEB) return;
  const { data: { session }, error: sessionError } = await supabase.auth.getSession();
  if (sessionError || !session) return;
  const db = await getDB();
  const [stationResult, tierResult, bookingResult, venueResult] = await Promise.all([
    supabase.from("stations").select("*"),
    supabase.from("pricing_tiers").select("*"),
    supabase.from("bookings").select("*").order("created_at", { ascending: false }).limit(500),
    supabase.from("venue_settings").select("*").limit(1).maybeSingle()
  ]);
  const failure = stationResult.error || tierResult.error || bookingResult.error || venueResult.error;
  if (failure) throw failure;
  for (const row of stationResult.data || []) {
    const dirty = await db.select("SELECT dirty FROM stations WHERE id = ?", [String(row.id)]);
    if (dirty[0]?.dirty) continue;
    await db.execute(`INSERT OR REPLACE INTO stations (id,name,category,level,description,status,dirty,pos_x,pos_y) VALUES (?,?,?,?,?,?,0,?,?)`,
      [String(row.id),row.name,row.category,row.level,row.description,row.status,row.pos_x ?? null,row.pos_y ?? null]);
  }
  const pricingMapping = await getMeta(db,"pricing_id_map",{});
  for (const row of tierResult.data || []) {
    const localId = Object.keys(pricingMapping).find(key => String(pricingMapping[key]) === String(row.id)) || String(row.id);
    pricingMapping[localId] = row.id;
    const dirty = await db.select("SELECT dirty FROM pricing_tiers WHERE id = ?",[localId]);
    if (dirty[0]?.dirty) continue;
    await db.execute(`INSERT OR REPLACE INTO pricing_tiers (id,station_category,label,price,duration_minutes,start_time,end_time,dirty) VALUES (?,?,?,?,?,?,?,0)`,
      [localId,row.station_category,row.label,row.price,row.duration_minutes,row.start_time ?? null,row.end_time ?? null]);
  }
  await setMeta(db,"pricing_id_map",pricingMapping);
  const mapping = await getMeta(db,"booking_id_map",{});
  for (const row of bookingResult.data || []) {
    const localId = Object.keys(mapping).find(key => Number(mapping[key]) === Number(row.id)) || String(row.id);
    const dirty = await db.select("SELECT dirty FROM bookings WHERE id = ?",[localId]);
    if (dirty[0]?.dirty) continue;
    await db.execute(`INSERT OR REPLACE INTO bookings (id,station_id,user_id,full_name,contact_method,contact_value,booking_date,start_time,end_time,mode,quantity,total_due,status,reservation_code,created_at,dirty) VALUES (?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,0)`,
      [localId,row.station_id,row.user_id,row.full_name,row.contact_method,row.contact_value,row.booking_date,row.start_time,row.end_time,row.mode,row.quantity,row.total_due,row.status,row.reservation_code,row.created_at]);
  }
  if (venueResult.data) {
    const row = venueResult.data;
    const dirty = await db.select("SELECT dirty FROM venue_settings WHERE id = ?",[row.id]);
    if (!dirty[0]?.dirty) await db.execute(`INSERT OR REPLACE INTO venue_settings (id,name,address,hours,opening_time,closing_time,display_closing_string,current_rating,alarm_sound_url,dirty) VALUES (?,?,?,?,?,?,?,?,?,0)`,
      [row.id,row.name,row.address,row.hours,row.opening_time,row.closing_time,row.display_closing_string,row.current_rating,row.alarm_sound_url]);
  }
}

export async function pushToCloud() {
  if (WEB || syncRunning) return;
  // Existing desktop synchronization is intentionally retained below.
  const { data: { session }, error: sessionError } = await supabase.auth.getSession();
  if (sessionError || !session) return;
  syncRunning = true;
  try {
    const db = await getDB();
    const mapping = await getMeta(db,"booking_id_map",{});
    const pricingMapping = await getMeta(db,"pricing_id_map",{});
    const bookings = await db.select("SELECT * FROM bookings WHERE dirty = 1");
    for (const b of bookings) {
      const payload = {station_id:b.station_id,user_id:b.user_id||null,full_name:b.full_name,contact_method:b.contact_method,contact_value:b.contact_value,booking_date:b.booking_date,start_time:b.start_time,end_time:b.end_time,mode:b.mode,quantity:b.quantity,total_due:b.total_due,status:b.status,reservation_code:b.reservation_code};
      let result;
      if (mapping[b.id]) result=await supabase.from("bookings").update(payload).eq("id",mapping[b.id]).select("id").single();
      else if (/^\\d+$/.test(String(b.id))) {
        result=await supabase.from("bookings").update(payload).eq("id",Number(b.id)).select("id").maybeSingle();
        if (!result.error&&!result.data) result=await supabase.from("bookings").insert(payload).select("id").single();
      } else result=await supabase.from("bookings").insert(payload).select("id").single();
      if (!result.error&&result.data) {mapping[b.id]=result.data.id;await db.execute("UPDATE bookings SET dirty=0 WHERE id=?",[b.id]);}
      else if(result.error) console.error("Booking cloud sync failed:",result.error);
    }
    const tiers=await db.select("SELECT * FROM pricing_tiers WHERE dirty=1");
    for(const tier of tiers){
      const payload={station_category:tier.station_category,label:tier.label,price:tier.price,duration_minutes:tier.duration_minutes,start_time:tier.start_time??null,end_time:tier.end_time??null};
      const cloudId=pricingMapping[tier.id]||(Object.values(pricingMapping).some(id=>String(id)===String(tier.id))?tier.id:null);
      const result=cloudId?await supabase.from("pricing_tiers").update(payload).eq("id",cloudId).select("id").single():await supabase.from("pricing_tiers").insert(payload).select("id").single();
      if(!result.error&&result.data){pricingMapping[tier.id]=result.data.id;await db.execute("UPDATE pricing_tiers SET dirty=0 WHERE id=?",[tier.id]);}
    }
    await setMeta(db,"pricing_id_map",pricingMapping);
    const tierDeletes=await getMeta(db,"pending_pricing_tier_deletes",[]);const remainingTierDeletes=[];
    for(const id of tierDeletes){const cloudId=pricingMapping[id]||(Object.values(pricingMapping).some(value=>String(value)===String(id))?id:null);if(cloudId){const {error}=await supabase.from("pricing_tiers").delete().eq("id",cloudId);if(error)remainingTierDeletes.push(id);else for(const key of Object.keys(pricingMapping))if(String(pricingMapping[key])===String(cloudId))delete pricingMapping[key];}}
    await setMeta(db,"pending_pricing_tier_deletes",remainingTierDeletes);await setMeta(db,"pricing_id_map",pricingMapping);
    const stations=await db.select("SELECT * FROM stations WHERE dirty=1");
    for(const row of stations){const {error}=await supabase.from("stations").upsert({id:row.id,name:row.name,category:row.category,level:row.level,description:row.description,status:row.status,pos_x:row.pos_x,pos_y:row.pos_y},{onConflict:"id"});if(!error)await db.execute("UPDATE stations SET dirty=0 WHERE id=?",[row.id]);}
    const venues=await db.select("SELECT * FROM venue_settings WHERE dirty=1");
    for(const row of venues){const {error}=await supabase.from("venue_settings").update({opening_time:row.opening_time,closing_time:row.closing_time,display_closing_string:row.display_closing_string,current_rating:row.current_rating,alarm_sound_url:row.alarm_sound_url}).eq("id",row.id);if(!error)await db.execute("UPDATE venue_settings SET dirty=0 WHERE id=?",[row.id]);}
    const pending=await getMeta(db,"pending_deletes",[]);const remaining=[];
    for(const id of pending){const cloudId=mapping[id];if(!cloudId)continue;const {error}=await supabase.from("bookings").delete().eq("id",cloudId);if(error)remaining.push(id);else delete mapping[id];}
    await setMeta(db,"pending_deletes",remaining);
    const stationDeletes=await getMeta(db,"pending_station_deletes",[]);const remainingStationDeletes=[];
    for(const id of stationDeletes){const {error}=await supabase.from("stations").delete().eq("id",id);if(error)remainingStationDeletes.push(id);}
    await setMeta(db,"pending_station_deletes",remainingStationDeletes);await setMeta(db,"booking_id_map",mapping);
  } finally {syncRunning=false;}
}

export async function createLocalBooking(booking) {
  if (WEB) {
    const { data, error } = await supabase.from("bookings").insert({
      station_id:booking.station_id,user_id:booking.user_id||null,full_name:booking.full_name,
      contact_method:booking.contact_method,contact_value:booking.contact_value,booking_date:booking.booking_date,
      start_time:booking.start_time,end_time:booking.end_time,mode:booking.mode,quantity:booking.quantity||1,
      total_due:booking.total_due,status:booking.status||"Pending",reservation_code:booking.reservation_code
    }).select("id").single();
    if(error) throw error;
    return data.id;
  }
  const db=await getDB();const id=booking.id||crypto.randomUUID();
  await db.execute(`INSERT INTO bookings (id,station_id,user_id,full_name,contact_method,contact_value,booking_date,start_time,end_time,mode,quantity,total_due,status,reservation_code,created_at,dirty) VALUES (?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,1)`,
    [String(id),booking.station_id,booking.user_id||null,booking.full_name,booking.contact_method,booking.contact_value,booking.booking_date,booking.start_time,booking.end_time,booking.mode,booking.quantity||1,booking.total_due,booking.status||"Pending",booking.reservation_code,new Date().toISOString()]);
  pushToCloud().catch(()=>{});return id;
}

export async function deleteLocalBooking(id) {
  if(WEB){const {error}=await supabase.from("bookings").delete().eq("id",id);if(error)throw error;return;}
  const db=await getDB();const pending=await getMeta(db,"pending_deletes",[]);if(!pending.includes(String(id))){pending.push(String(id));await setMeta(db,"pending_deletes",pending);}
  await db.execute("DELETE FROM bookings WHERE id=?",[String(id)]);pushToCloud().catch(()=>{});
}

export async function updateLocalStationStatus(id,status) {
  if(WEB){const {error}=await supabase.from("stations").update({status}).eq("id",String(id));if(error)throw error;return;}
  const db=await getDB();await db.execute("UPDATE stations SET status=?,dirty=1 WHERE id=?",[status,String(id)]);pushToCloud().catch(()=>{});
}

export async function getLocalBookingsByDate(date) {
  if(WEB){const {data,error}=await supabase.from("bookings").select("*").eq("booking_date",date).order("start_time");if(error)throw error;return data||[];}
  const db=await getDB();return db.select("SELECT * FROM bookings WHERE booking_date=? ORDER BY start_time",[date]);
}

export async function getLocalStations() {
  if(WEB){const {data,error}=await supabase.from("stations").select("*").order("id");if(error)throw error;return data||[];}
  const db=await getDB();return db.select("SELECT * FROM stations");
}

export async function getLocalPricingTiers() {
  if(WEB){const {data,error}=await supabase.from("pricing_tiers").select("*").order("id");if(error)throw error;return data||[];}
  const db=await getDB();return db.select("SELECT * FROM pricing_tiers");
}

export async function createLocalStation(station) {
  if(WEB){const {error}=await supabase.from("stations").insert({id:String(station.id),name:station.name,category:station.category,level:station.level,description:station.description||"",status:station.status||"Available",pos_x:station.pos_x??null,pos_y:station.pos_y??null});if(error)throw error;return;}
  const db=await getDB();await db.execute(`INSERT INTO stations (id,name,category,level,description,status,pos_x,pos_y,dirty) VALUES (?,?,?,?,?,?,?,?,1)`,
    [String(station.id),station.name,station.category,station.level,station.description||"",station.status||"Available",station.pos_x??null,station.pos_y??null]);pushToCloud().catch(()=>{});
}

export async function updateLocalStation(station) {
  if(WEB){const {error}=await supabase.from("stations").update({name:station.name,category:station.category,level:station.level,description:station.description||"",status:station.status,pos_x:station.pos_x??null,pos_y:station.pos_y??null}).eq("id",String(station.id));if(error)throw error;return;}
  const db=await getDB();await db.execute("UPDATE stations SET name=?,category=?,level=?,description=?,status=?,pos_x=?,pos_y=?,dirty=1 WHERE id=?",
    [station.name,station.category,station.level,station.description||"",station.status,station.pos_x??null,station.pos_y??null,String(station.id)]);pushToCloud().catch(()=>{});
}

export async function deleteLocalStation(id) {
  if(WEB){const {error}=await supabase.from("stations").delete().eq("id",String(id));if(error)throw error;return;}
  const db=await getDB();const key=String(id);const pending=await getMeta(db,"pending_station_deletes",[]);if(!pending.includes(key)){pending.push(key);await setMeta(db,"pending_station_deletes",pending);}
  await db.execute("DELETE FROM stations WHERE id=?",[key]);pushToCloud().catch(console.error);
}

export async function getLocalVenueSettings() {
  if(WEB){const {data,error}=await supabase.from("venue_settings").select("*").order("id").limit(1).maybeSingle();if(error)throw error;return data||null;}
  const db=await getDB();const rows=await db.select("SELECT * FROM venue_settings ORDER BY id LIMIT 1");return rows[0]||null;
}

export async function updateLocalVenueSettings(settings) {
  if(WEB){const {error}=await supabase.from("venue_settings").update({opening_time:settings.opening_time,closing_time:settings.closing_time,display_closing_string:settings.display_closing_string,current_rating:Number(settings.current_rating)||0,alarm_sound_url:settings.alarm_sound_url}).eq("id",settings.id);if(error)throw error;return;}
  const db=await getDB();await db.execute("UPDATE venue_settings SET opening_time=?,closing_time=?,display_closing_string=?,current_rating=?,alarm_sound_url=?,dirty=1 WHERE id=?",
    [settings.opening_time,settings.closing_time,settings.display_closing_string,Number(settings.current_rating)||0,settings.alarm_sound_url,settings.id]);pushToCloud().catch(console.error);
}

export async function createLocalPricingTier(tier) {
  if(WEB){const {error}=await supabase.from("pricing_tiers").insert({station_category:tier.station_category,label:tier.label,price:Number(tier.price)||0,duration_minutes:tier.duration_minutes||60,start_time:tier.start_time||null,end_time:tier.end_time||null});if(error)throw error;return;}
  const db=await getDB();await db.execute("INSERT INTO pricing_tiers (id,station_category,label,price,duration_minutes,start_time,end_time,dirty) VALUES (?,?,?,?,?,?,?,1)",
    [crypto.randomUUID(),tier.station_category,tier.label,Number(tier.price)||0,tier.duration_minutes||60,tier.start_time||null,tier.end_time||null]);pushToCloud().catch(console.error);
}

export async function updateLocalPricingTier(tier) {
  if(WEB){const {error}=await supabase.from("pricing_tiers").update({label:tier.label,price:Number(tier.price)||0,start_time:tier.start_time||null,end_time:tier.end_time||null,duration_minutes:tier.duration_minutes}).eq("id",tier.id);if(error)throw error;return;}
  const db=await getDB();await db.execute("UPDATE pricing_tiers SET label=?,price=?,start_time=?,end_time=?,dirty=1 WHERE id=?",
    [tier.label,Number(tier.price)||0,tier.start_time||null,tier.end_time||null,String(tier.id)]);pushToCloud().catch(console.error);
}

export async function deleteLocalPricingTier(id) {
  if(WEB){const {error}=await supabase.from("pricing_tiers").delete().eq("id",id);if(error)throw error;return;}
  const db=await getDB();const key=String(id);const pending=await getMeta(db,"pending_pricing_tier_deletes",[]);if(!pending.includes(key)){pending.push(key);await setMeta(db,"pending_pricing_tier_deletes",pending);}
  await db.execute("DELETE FROM pricing_tiers WHERE id=?",[key]);pushToCloud().catch(console.error);
}
