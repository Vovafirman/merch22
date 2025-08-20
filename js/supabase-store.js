// Cloud data layer for products and page content
// Pure JS (no <script> tags). Requires supabase client (supabase-init.js) and CDN lib in <head>.

const Store = (() => {
  const BUCKET = 'images';
  const PLACEHOLDER = 'placeholder.jpg';

  const toJson = (v) => (v == null ? null : Array.isArray(v) ? v : [v]);

  async function currentUser() {
    const { data: { user } } = await window.supabase.auth.getUser();
    return user || null;
  }

  async function login(email, password) {
    const { error } = await window.supabase.auth.signInWithPassword({ email, password });
    if (error) throw error;
  }

  async function logout() {
    await window.supabase.auth.signOut();
  }

  async function uploadImages(fileList) {
    const user = await currentUser();
    if (!user) throw new Error('Требуется вход');
    const files = Array.from(fileList || []);
    const urls = [];
    for (const f of files) {
      const path = `${user.id}/${Date.now()}-${(f.name || 'image').replace(/[^\w.\-]+/g,'_')}`;
      const { error } = await window.supabase.storage.from(BUCKET).upload(path, f, { upsert: false, contentType: f.type || 'application/octet-stream' });
      if (error) throw error;
      const { data } = window.supabase.storage.from(BUCKET).getPublicUrl(path);
      urls.push(data.publicUrl);
    }
    return urls;
  }

  async function saveProduct(p) {
    // normalize and prune to avoid schema mismatch; prevent spam inserts
    const allowed = new Set(['id','name','description','price','category','material','season','style','country','washing','composition','care','sizes','colors','images']);
    const base = {};
    for (const k in p) if (allowed.has(k)) base[k] = p[k];
    if (p.id != null && !isNaN(Number(p.id))) base.id = Number(p.id);
    base.images = toJson(base.images) || [PLACEHOLDER];
    base.sizes = toJson(base.sizes);
    base.colors = toJson(base.colors);

    // robust write with column-pruning on unknown-column errors
    async function writeOnce(payload, isUpdate) {
      if (isUpdate) {
        return window.supabase.from('products').update(payload).eq('id', payload.id).select().maybeSingle();
      } else {
        return window.supabase.from('products').insert(payload).select().single();
      }
    }

    async function safeWrite(payload, isUpdate, attempts = 0) {
      const { data, error } = await writeOnce(payload, isUpdate);
      if (!error) return data || payload;
      // Try to detect missing column and remove it
      const msg = String(error.message || error?.hint || '');
      const m = msg.match(/\'([^']+)\'\s+column/i);
      if (m && attempts < 10) {
        const col = m[1];
        const next = { ...payload };
        delete next[col];
        return safeWrite(next, isUpdate, attempts + 1);
      }
      throw error;
    }

    // Use UPSERT to avoid 406 when row doesn't exist yet
    async function upsertOnce(payload){
      return window.supabase.from('products').upsert(payload, { onConflict: 'id' }).select().single();
    }
    async function safeUpsert(payload, attempts=0){
      const { data, error } = await upsertOnce(payload);
      if (!error) return data || payload;
      const msg = String(error.message||error?.hint||'');
      const m = msg.match(/\'([^']+)\'\s+column/i);
      if (m && attempts < 10){
        const col = m[1];
        const next = { ...payload }; delete next[col];
        return safeUpsert(next, attempts+1);
      }
      // Do not remove id automatically to avoid дубликаты пачками
      throw error;
    }

    const result = await safeUpsert(base);
    return result?.id || base.id;
  }

  async function listProducts() {
    const { data, error } = await window.supabase.from('products').select('*').order('id');
    if (error) throw error;
    return data || [];
  }

  async function getProduct(id) {
    const { data, error } = await window.supabase.from('products').select('*').eq('id', id).single();
    if (error) throw error;
    return data;
  }

  function subscribeProducts(onChange) {
    const ch = window.supabase
      .channel('products-realtime')
      .on('postgres_changes', { event: '*', schema: 'public', table: 'products' }, onChange)
      .subscribe();
    return () => window.supabase.removeChannel(ch);
  }

  // Page content (banners, transitions, about/main blocks)
  async function loadContent(key) {
    const { data, error } = await window.supabase.from('page_content').select('*').eq('key', key).single();
    if (error && error.code !== 'PGRST116') throw error;
    return data ? data.data : null;
  }

  async function saveContent(key, dataJson) {
    const { error } = await window.supabase.from('page_content')
      .upsert({ key, data: dataJson, updated_at: new Date().toISOString() });
    if (error) throw error;
  }

  function subscribeContent(onChange) {
    const ch = window.supabase
      .channel('content-realtime')
      .on('postgres_changes', { event: '*', schema: 'public', table: 'page_content' }, onChange)
      .subscribe();
    return () => window.supabase.removeChannel(ch);
  }

  // Orders / Appeals / Events (for online admin)
  async function listOrders() {
    const { data, error } = await window.supabase.from('orders').select('*').order('date', { ascending: false });
    if (error) throw error;
    return data || [];
  }

  async function listAppeals() {
    const { data, error } = await window.supabase.from('contact_forms').select('*').order('timestamp', { ascending: false });
    if (error) throw error;
    return data || [];
  }

  async function logEvent(eventType, page, meta) {
    return window.supabase.from('events').insert({ event_type: eventType, page, meta: meta || {} });
  }

  // Orders CRUD
  async function createOrder(orderUi){
    // map UI payload → DB columns (snake_case)
    const row = {
      order_number: orderUi.orderNumber,
      user_email: orderUi.userEmail,
      user_id: orderUi.userId,
      user_profile: orderUi.userProfile || {},
      date: orderUi.date || new Date().toISOString(),
      items: orderUi.items || [],
      subtotal: orderUi.subtotal || 0,
      shipping: orderUi.shipping || 0,
      discount: orderUi.discount || 0,
      total: orderUi.total || 0,
      status: orderUi.status || 'В сборке',
      promo_code: orderUi.promoCode || null,
      tracking_number: orderUi.trackingNumber || null,
      tracking_link: orderUi.trackingLink || null,
      tracking_confirmed: orderUi.trackingConfirmed || false
    };
    const { data, error } = await window.supabase.from('orders').insert(row).select().single();
    if (error) throw error;
    return data;
  }
  async function updateOrder(orderId, patch){
    const row = {};
    if ('status' in patch) row.status = patch.status;
    if ('trackingNumber' in patch) row.tracking_number = patch.trackingNumber;
    if ('trackingLink' in patch) row.tracking_link = patch.trackingLink;
    if ('trackingConfirmed' in patch) row.tracking_confirmed = patch.trackingConfirmed;
    const { data, error } = await window.supabase.from('orders').update(row).eq('id', orderId).select().maybeSingle();
    if (error) throw error;
    return data;
  }

  // Appeals create
  async function createAppeal(appealUi){
    const row = {
      appeal_number: appealUi.appealNumber,
      name: appealUi.name,
      surname: appealUi.surname,
      email: appealUi.email,
      topic: appealUi.topic,
      message: appealUi.message,
      timestamp: appealUi.timestamp || new Date().toISOString(),
      status: appealUi.status || 'new'
    };
    const { data, error } = await window.supabase.from('contact_forms').insert(row).select().single();
    if (error) throw error;
    return data;
  }

  // Promo codes
  function mapPromoDbToUi(r){
    return {
      id: r.id,
      code: r.code,
      type: r.type,
      value: r.value,
      startDate: r.start_date || r.startDate,
      endDate: r.end_date || r.endDate,
      usageCount: r.usage_count ?? r.usageCount ?? 0,
      createdAt: r.created_at || r.createdAt
    };
  }
  function mapPromoUiToDb(u){
    return {
      id: u.id,
      code: u.code,
      type: u.type,
      value: u.value,
      start_date: u.startDate,
      end_date: u.endDate,
      usage_count: u.usageCount ?? 0,
      created_at: u.createdAt || new Date().toISOString()
    };
  }
  async function listPromocodes(){
    const { data, error } = await window.supabase.from('promo_codes').select('*').order('created_at', { ascending: false });
    if (error) throw error;
    return (data||[]).map(mapPromoDbToUi);
  }
  async function savePromocode(ui){
    const row = mapPromoUiToDb(ui);
    // Try upsert first
    let res;
    try {
      const r = await window.supabase.from('promo_codes').upsert(row, { onConflict: 'id' }).select().single();
      if (r.error) throw r.error;
      res = r.data;
    } catch (e) {
      // Fallback: if id type mismatch or constraint, try insert
      const insertRow = { ...row };
      if (!ui.id) delete insertRow.id; // let DB generate if schema uses default
      const r2 = await window.supabase.from('promo_codes').insert(insertRow).select().single();
      if (r2.error) throw r2.error;
      res = r2.data;
    }
    return mapPromoDbToUi(res);
  }
  async function deletePromocode(id){
    const { error } = await window.supabase.from('promo_codes').delete().eq('id', id);
    if (error) throw error;
  }

  // Discounts
  function mapDiscountDbToUi(r){
    return {
      id: r.id,
      productId: String(r.product_id ?? r.productId ?? ''),
      type: r.type,
      value: r.value,
      startDate: r.start_date || r.startDate,
      endDate: r.end_date || r.endDate,
      createdAt: r.created_at || r.createdAt
    };
  }
  function mapDiscountUiToDb(u){
    return {
      id: u.id,
      product_id: u.productId,
      type: u.type,
      value: u.value,
      start_date: u.startDate,
      end_date: u.endDate,
      created_at: u.createdAt || new Date().toISOString()
    };
  }
  async function listDiscounts(){
    const { data, error } = await window.supabase.from('discounts').select('*').order('created_at', { ascending: false });
    if (error) throw error;
    return (data||[]).map(mapDiscountDbToUi);
  }
  async function saveDiscount(ui){
    const row = mapDiscountUiToDb(ui);
    // Try upsert first
    let res;
    try {
      const r = await window.supabase.from('discounts').upsert(row, { onConflict: 'id' }).select().single();
      if (r.error) throw r.error;
      res = r.data;
    } catch (e) {
      // Fallback insert without id if schema expects generated id
      const insertRow = { ...row };
      if (!ui.id) delete insertRow.id;
      const r2 = await window.supabase.from('discounts').insert(insertRow).select().single();
      if (r2.error) throw r2.error;
      res = r2.data;
    }
    return mapDiscountDbToUi(res);
  }
  async function deleteDiscount(id){
    const { error } = await window.supabase.from('discounts').delete().eq('id', id);
    if (error) throw error;
  }

  // Profile functions
  async function getProfile(userId) {
    const { data, error } = await window.supabase.from('profiles').select('*').eq('id', userId).single();
    if (error) throw error;
    return data;
  }

  async function updateProfile(userId, profileData) {
    const { data, error } = await window.supabase.from('profiles').update(profileData).eq('id', userId).select().single();
    if (error) throw error;
    return data;
  }

  async function createProfile(userId, profileData) {
    const { data, error } = await window.supabase.from('profiles').insert({ id: userId, ...profileData }).select().single();
    if (error) throw error;
    return data;
  }

  return { currentUser, login, logout, uploadImages, saveProduct, listProducts, getProduct, subscribeProducts, loadContent, saveContent, subscribeContent, listOrders, listAppeals, logEvent, listPromocodes, savePromocode, deletePromocode, listDiscounts, saveDiscount, deleteDiscount, createOrder, updateOrder, createAppeal, getProfile, updateProfile, createProfile, PLACEHOLDER };
})();

window.Store = Store;


