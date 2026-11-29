(() => {
  const $ = selector => document.querySelector(selector);
  const money = value => new Intl.NumberFormat("en-NG",{style:"currency",currency:"NGN",maximumFractionDigits:0}).format(value || 0);
  const escapeHtml = value => String(value ?? "").replace(/[&<>"']/g, c => ({"&":"&amp;","<":"&lt;",">":"&gt;",'"':"&quot;","'":"&#39;"}[c]));
  const state = { restaurants:[], products:[], selected:new Map(), assignments:new Map(), account:null, quote:null, step:1 };
  async function api(url, options={}) {
    const response = await fetch(url,{credentials:"same-origin",...options,headers:{...(options.body?{"Content-Type":"application/json"}:{}),...(options.headers||{})}});
    const data = await response.json().catch(()=>({}));
    if(!response.ok) throw new Error(data.error || "Could not load ChowOnCampus.");
    return data;
  }
  function availableRestaurantsFor(product) {
    return product.offers.filter(offer => offer.restaurant.online && !offer.restaurant.ordersPaused && offer.item.available !== false);
  }
  function buildCatalogue(restaurants) {
    const map = new Map();
    restaurants.forEach(restaurant => (restaurant.items || []).forEach(item => {
      if(item.available === false || !restaurant.online || restaurant.ordersPaused) return;
      const key = [String(item.name||"").trim().toLowerCase(),String(item.category||"").trim().toLowerCase()].join("|");
      if(!map.has(key)) map.set(key,{key,name:item.name,category:item.category||"Campus favourites",emoji:item.emoji||"🍽️",offers:[]});
      map.get(key).offers.push({restaurant,item});
    }));
    return [...map.values()].sort((a,b)=>a.name.localeCompare(b.name));
  }
  function renderCatalogue() {
    const query=$("#catalogSearch").value.trim().toLowerCase();
    const products=state.products.filter(p=>!query || (p.name+" "+p.category).toLowerCase().includes(query));
    $("#catalogue").innerHTML=products.length ? products.map(p=>{
      const prices=p.offers.map(o=>Number(o.item.price)||0);
      const qty=state.selected.get(p.key)||0;
      return '<article class="multi-card"><div style="font-size:28px">'+escapeHtml(p.emoji)+'</div><h3>'+escapeHtml(p.name)+'</h3><p>'+escapeHtml(p.category)+' · '+p.offers.length+' restaurant option'+(p.offers.length===1?"":"s")+'</p><div class="multi-price">From '+money(Math.min(...prices))+'</div><div class="multi-qty"><button type="button" data-change="-1" data-key="'+escapeHtml(p.key)+'" aria-label="Remove one '+escapeHtml(p.name)+'" '+(!qty?'disabled':'')+'>−</button><strong>'+qty+'</strong><button type="button" data-change="1" data-key="'+escapeHtml(p.key)+'" aria-label="Add one '+escapeHtml(p.name)+'">+</button></div></article>';
    }).join("") : '<div class="multi-empty">No matching available items. Try another search.</div>';
    const count=[...state.selected.values()].reduce((sum,n)=>sum+n,0);
    $("#selectedCount").textContent=count+" item"+(count===1?"":"s")+" selected";
    $("#toRestaurants").disabled=count===0;
  }
  function renderRestaurantChoices() {
    const chosen=state.products.filter(p=>(state.selected.get(p.key)||0)>0);
    $("#restaurantChoices").innerHTML=chosen.map(p=>{
      const offers=availableRestaurantsFor(p),current=state.assignments.get(p.key)||"";
      return '<div class="multi-row"><div><h3>'+escapeHtml(p.name)+' × '+state.selected.get(p.key)+'</h3><p>'+escapeHtml(p.category)+' · choose which restaurant should prepare this item</p></div><select data-assign="'+escapeHtml(p.key)+'" aria-label="Restaurant for '+escapeHtml(p.name)+'"><option value="">Select a restaurant</option>'+offers.map(o=>'<option value="'+escapeHtml(o.restaurant.id)+'" '+(current===o.restaurant.id?'selected':'')+'>'+escapeHtml(o.restaurant.name)+' — '+money(o.item.price)+' each</option>').join("")+'</select></div>';
    }).join("");
  }
  function selectedLines() {
    return state.products.filter(p=>(state.selected.get(p.key)||0)>0).map(p=>{
      const restaurantId=state.assignments.get(p.key);
      const offer=p.offers.find(o=>o.restaurant.id===restaurantId && o.restaurant.online && !o.restaurant.ordersPaused && o.item.available!==false);
      return offer ? {restaurantId:offer.restaurant.id,itemId:offer.item.id,qty:state.selected.get(p.key)} : null;
    }).filter(Boolean);
  }
  function renderQuote(quote) {
    $("#orderReview").innerHTML=quote.suborders.map(g=>'<article class="multi-vendor"><h3>'+escapeHtml(g.restaurantName)+'</h3><ul>'+g.items.map(i=>'<li>'+i.qty+' × '+escapeHtml(i.name)+' — '+money(i.price*i.qty)+'</li>').join("")+'</ul>'+
      '<div class="multi-summary"><span>Food subtotal</span><strong>'+money(g.foodSubtotal)+'</strong></div>'+
      '<div class="multi-summary"><span>Packaging</span><strong>'+money(g.packagingFee)+'</strong></div>'+
      '<div class="multi-summary"><span>Separate delivery fee</span><strong>'+money(g.deliveryFee)+'</strong></div>'+
      (g.roomDeliveryFee?'<div class="multi-summary"><span>Room delivery</span><strong>'+money(g.roomDeliveryFee)+'</strong></div>':'')+
      '<div class="multi-summary"><span>Student service fee</span><strong>'+money(g.paymentFee)+'</strong></div>'+
      '<div class="multi-summary"><strong>Suborder total</strong><strong>'+money(g.total)+'</strong></div>'+
      '<p class="multi-muted" style="font-size:12px">Independent restaurant suborder. Delivery-agent dispatch starts after restaurant acceptance and ready-for-pickup.</p></article>').join("")+
      '<div class="multi-summary"><span>Number of restaurants / deliveries</span><strong>'+quote.restaurantCount+'</strong></div>'+
      '<div class="multi-summary"><span>Food subtotal</span><strong>'+money(quote.totals.foodSubtotal)+'</strong></div>'+
      '<div class="multi-summary"><span>Packaging total</span><strong>'+money(quote.totals.packagingFee)+'</strong></div>'+
      '<div class="multi-summary"><span>Delivery total</span><strong>'+money(quote.totals.deliveryFee)+'</strong></div>'+
      (quote.totals.roomDeliveryFee?'<div class="multi-summary"><span>Room delivery total</span><strong>'+money(quote.totals.roomDeliveryFee)+'</strong></div>':'')+
      '<div class="multi-summary"><span>Service fee total</span><strong>'+money(quote.totals.paymentFee)+'</strong></div>'+
      '<div class="multi-summary" style="font-size:19px"><strong>Verified estimated total</strong><strong>'+money(quote.totals.total)+'</strong></div>';
  }
  function setStep(step) {
    state.step=step; state.quote=null;
    [1,2,3].forEach(n=>$("#step"+n).hidden=n!==step);
    document.querySelectorAll("[data-step-label]").forEach(el=>el.classList.toggle("active",Number(el.dataset.stepLabel)===step));
    window.scrollTo({top:0,behavior:"smooth"});
    if(step===2) renderRestaurantChoices();
    if(step===3) $("#orderReview").innerHTML='<div class="multi-empty">Enter delivery details, share your GPS pin, then calculate the verified price.</div>';
  }
  async function calculateQuote() {
    $("#orderReview").innerHTML='<div class="multi-empty">Checking live menus and calculating each restaurant suborder…</div>';
    const latitude=$("#latitude").value,longitude=$("#longitude").value;
    if(!latitude || !longitude) { $("#orderReview").innerHTML='<div class="multi-alert">Use the GPS button to select your campus delivery point before calculating.</div>';return; }
    if(!$("#hostel").value.trim()) { $("#orderReview").innerHTML='<div class="multi-alert">Enter your hostel or residence first.</div>';return; }
    if($("#deliveryType").value==="room" && !$("#studentGender").value) { $("#orderReview").innerHTML='<div class="multi-alert">Select your gender for room-delivery agent matching.</div>';return; }
    try {
      const quote=await api("/api/multi-orders/quote",{method:"POST",body:JSON.stringify({
        items:selectedLines(),deliveryType:$("#deliveryType").value,studentGender:$("#studentGender").value,
        latitude:Number(latitude),longitude:Number(longitude)
      })});
      state.quote=quote; renderQuote(quote); $("#saveReview").disabled=false;
    } catch(error) { state.quote=null; $("#saveReview").disabled=true; $("#orderReview").innerHTML='<div class="multi-alert">'+escapeHtml(error.message)+'</div>'; }
  }
  async function init() {
    try {
      const [menu,me]=await Promise.all([api("/api/menu"),api("/api/me")]);
      if(!me.account || me.account.role!=="student") {
        $("#catalogue").innerHTML='<div class="multi-empty">Please sign in with your student account to use the campus ordering catalogue. <a href="/">Go to login</a>.</div>';
        return;
      }
      state.account=me.account; state.restaurants=menu.restaurants||[];
      state.products=buildCatalogue(state.restaurants); renderCatalogue();
      if(!state.products.length) $("#catalogue").innerHTML='<div class="multi-empty">No available food items are listed right now.</div>';
    } catch(error) { $("#catalogue").innerHTML='<div class="multi-empty">'+escapeHtml(error.message)+'</div>'; }
  }
  $("#catalogSearch").addEventListener("input",renderCatalogue);
  $("#catalogue").addEventListener("click",event=>{
    const button=event.target.closest("[data-change]"); if(!button)return;
    const key=button.dataset.key,qty=state.selected.get(key)||0,next=qty+Number(button.dataset.change);
    if(next<=0) state.selected.delete(key); else state.selected.set(key,Math.min(20,next));
    state.quote=null; renderCatalogue();
  });
  $("#toRestaurants").addEventListener("click",()=>{
    state.products.filter(p=>(state.selected.get(p.key)||0)>0).forEach(p=>{
      const existing=state.assignments.get(p.key);
      if(!p.offers.some(o=>o.restaurant.id===existing && o.restaurant.online && !o.restaurant.ordersPaused && o.item.available!==false)) state.assignments.delete(p.key);
    });
    setStep(2);
  });
  $("#restaurantChoices").addEventListener("change",event=>{
    const select=event.target.closest("[data-assign]"); if(select) { if(select.value)state.assignments.set(select.dataset.assign,select.value);else state.assignments.delete(select.dataset.assign); }
  });
  $("#backToItems").addEventListener("click",()=>setStep(1));
  $("#toDelivery").addEventListener("click",()=>{
    if(selectedLines().length!==state.products.filter(p=>(state.selected.get(p.key)||0)>0).length){alert("Choose a restaurant for every selected item.");return;}
    setStep(3);
  });
  $("#deliveryType").addEventListener("change",()=>{
    const room=$("#deliveryType").value==="room";$("#roomWrap").hidden=!room;$("#genderWrap").hidden=!room;
    state.quote=null;$("#saveReview").disabled=true;
  });
  $("#useLocation").addEventListener("click",()=>{
    if(!navigator.geolocation){$("#locationStatus").textContent="GPS is not supported by this browser.";return;}
    $("#locationStatus").textContent="Requesting your location…";
    navigator.geolocation.getCurrentPosition(position=>{
      $("#latitude").value=position.coords.latitude;$("#longitude").value=position.coords.longitude;
      $("#locationStatus").textContent="GPS pin captured. Accuracy about "+Math.round(position.coords.accuracy)+" m.";
      state.quote=null;$("#saveReview").disabled=true;
    },error=>{
      $("#locationStatus").textContent=error.code===1?"Location permission was denied. Enable it in browser settings.":"Could not get your location. Try again outdoors.";
    },{enableHighAccuracy:true,timeout:15000,maximumAge:30000});
  });
  $("#calculateQuote").addEventListener("click",calculateQuote);
  $("#backToRestaurants").addEventListener("click",()=>setStep(2));
  $("#saveReview").addEventListener("click",()=>{
    if(!state.quote){$("#saveMessage").textContent="Calculate and verify the price first.";return;}
    if(!$("#hostel").value.trim()){ $("#saveMessage").textContent="Enter your hostel / residence first.";return; }
    if($("#deliveryType").value==="room"&&!$("#room").value.trim()){ $("#saveMessage").textContent="Enter your room number.";return; }
    const plan={items:selectedLines(),delivery:{hostel:$("#hostel").value.trim(),block:$("#block").value.trim(),room:$("#room").value.trim(),landmark:$("#landmark").value.trim(),type:$("#deliveryType").value,studentGender:$("#studentGender").value,latitude:Number($("#latitude").value),longitude:Number($("#longitude").value)},quote:state.quote,createdAt:new Date().toISOString(),status:"Draft — checkout not enabled"};
    try{sessionStorage.setItem("coc_multi_order_plan",JSON.stringify(plan));$("#saveMessage").textContent="Verified order plan saved in this browser session. No restaurant order, payment, or delivery dispatch has been created."; }catch{$("#saveMessage").textContent="This browser could not save the plan. You can still review it on this screen.";}
  });
  $("#saveReview").disabled=true;
  init();
})();