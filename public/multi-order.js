(() => {
  const $ = selector => document.querySelector(selector);
  const money = value => new Intl.NumberFormat("en-NG",{style:"currency",currency:"NGN",maximumFractionDigits:0}).format(value || 0);
  const escapeHtml = value => String(value ?? "").replace(/[&<>"']/g, c => ({"&":"&amp;","<":"&lt;",">":"&gt;",'"':"&quot;","'":"&#39;"}[c]));
  const state = { restaurants:[], products:[], selected:new Map(), assignments:new Map(), account:null, step:1 };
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
      const offers=availableRestaurantsFor(p);
      const current=state.assignments.get(p.key)||"";
      return '<div class="multi-row"><div><h3>'+escapeHtml(p.name)+' × '+state.selected.get(p.key)+'</h3><p>'+escapeHtml(p.category)+' · choose which restaurant should prepare this item</p></div><select data-assign="'+escapeHtml(p.key)+'" aria-label="Restaurant for '+escapeHtml(p.name)+'"><option value="">Select a restaurant</option>'+offers.map(o=>'<option value="'+escapeHtml(o.restaurant.id)+'" '+(current===o.restaurant.id?'selected':'')+'>'+escapeHtml(o.restaurant.name)+' — '+money(o.item.price)+' each</option>').join("")+'</select></div>';
    }).join("");
  }
  function groupAssignedItems() {
    const groups=new Map();
    state.products.filter(p=>(state.selected.get(p.key)||0)>0).forEach(p=>{
      const restaurantId=state.assignments.get(p.key);
      const offer=p.offers.find(o=>o.restaurant.id===restaurantId && o.restaurant.online && !o.restaurant.ordersPaused && o.item.available!==false);
      if(!offer) return;
      if(!groups.has(restaurantId)) groups.set(restaurantId,{restaurant:offer.restaurant,items:[],subtotal:0});
      const group=groups.get(restaurantId),qty=state.selected.get(p.key);
      group.items.push({name:p.name,qty,price:Number(offer.item.price)||0});
      group.subtotal+=(Number(offer.item.price)||0)*qty;
    });
    return [...groups.values()];
  }
  function renderReview() {
    const groups=groupAssignedItems(),room=$("#deliveryType").value==="room";
    const allAssigned=state.products.filter(p=>(state.selected.get(p.key)||0)>0).every(p=>state.assignments.has(p.key));
    if(!allAssigned || !$("#hostel").value.trim()) { $("#orderReview").innerHTML='<div class="multi-empty">Complete restaurant choices and enter your hostel to see the full estimate.</div>'; return; }
    let itemSubtotal=groups.reduce((s,g)=>s+g.subtotal,0);
    const packaging=groups.length*200,delivery=groups.length*300,roomFee=room?groups.length*100:0,service=Math.round(itemSubtotal*.01),total=itemSubtotal+packaging+delivery+roomFee+service;
    $("#orderReview").innerHTML=groups.map(g=>'<article class="multi-vendor"><h3>'+escapeHtml(g.restaurant.name)+'</h3><ul>'+g.items.map(i=>'<li>'+i.qty+' × '+escapeHtml(i.name)+' — '+money(i.price*i.qty)+'</li>').join("")+'</ul><p style="margin:9px 0 0;font-weight:800">Items subtotal: '+money(g.subtotal)+'</p><p class="multi-muted" style="font-size:12px">Separate restaurant suborder · delivery agent assigned after acceptance</p></article>').join("")+
      '<div class="multi-summary"><span>Food subtotal</span><strong>'+money(itemSubtotal)+'</strong></div>'+
      '<div class="multi-summary"><span>Packaging ('+groups.length+' restaurant'+(groups.length===1?'':'s')+')</span><strong>'+money(packaging)+'</strong></div>'+
      '<div class="multi-summary"><span>Delivery ('+groups.length+' separate deliveries)</span><strong>'+money(delivery)+'</strong></div>'+
      (room?'<div class="multi-summary"><span>Room delivery ('+groups.length+' suborders)</span><strong>'+money(roomFee)+'</strong></div>':'')+
      '<div class="multi-summary"><span>Student service fee (1%)</span><strong>'+money(service)+'</strong></div>'+
      '<div class="multi-summary" style="font-size:18px"><strong>Estimated total</strong><strong>'+money(total)+'</strong></div>'+
      '<p class="multi-muted" style="font-size:12px">Estimate uses the current flat campus fee rules. Final server-side pricing and any restaurant-specific charges will be confirmed before checkout is enabled.</p>';
  }
  function setStep(step) {
    state.step=step;
    [1,2,3].forEach(n=>$("#step"+n).hidden=n!==step);
    document.querySelectorAll("[data-step-label]").forEach(el=>el.classList.toggle("active",Number(el.dataset.stepLabel)===step));
    window.scrollTo({top:0,behavior:"smooth"});
    if(step===2) renderRestaurantChoices();
    if(step===3) renderReview();
  }
  async function init() {
    try {
      const [menu,me]=await Promise.all([api("/api/menu"),api("/api/me")]);
      state.restaurants=menu.restaurants||[];
      state.account=me.account;
      state.products=buildCatalogue(state.restaurants);
      renderCatalogue();
      if(!state.products.length) $("#catalogue").innerHTML='<div class="multi-empty">No available food items are listed right now.</div>';
    } catch(error) { $("#catalogue").innerHTML='<div class="multi-empty">'+escapeHtml(error.message)+'</div>'; }
  }
  $("#catalogSearch").addEventListener("input",renderCatalogue);
  $("#catalogue").addEventListener("click",event=>{
    const button=event.target.closest("[data-change]"); if(!button)return;
    const key=button.dataset.key,qty=state.selected.get(key)||0,next=qty+Number(button.dataset.change);
    if(next<=0) state.selected.delete(key); else state.selected.set(key,Math.min(20,next));
    renderCatalogue();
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
    const missing=state.products.filter(p=>(state.selected.get(p.key)||0)>0 && !state.assignments.has(p.key));
    if(missing.length){alert("Choose a restaurant for every selected item.");return;}
    setStep(3);
  });
  $("#deliveryType").addEventListener("change",()=>{
    const room=$("#deliveryType").value==="room";$("#roomWrap").hidden=!room;renderReview();
  });
  ["hostel","block","room","landmark"].forEach(id=>$("#"+id).addEventListener("input",renderReview));
  $("#backToRestaurants").addEventListener("click",()=>setStep(2));
  $("#saveReview").addEventListener("click",()=>{
    if(!$("#hostel").value.trim()){ $("#saveMessage").textContent="Enter your hostel / residence first.";return; }
    if($("#deliveryType").value==="room"&&!$("#room").value.trim()){ $("#saveMessage").textContent="Enter your room number.";return; }
    const plan={items:state.products.filter(p=>(state.selected.get(p.key)||0)>0).map(p=>({name:p.name,quantity:state.selected.get(p.key),restaurantId:state.assignments.get(p.key)})),delivery:{hostel:$("#hostel").value.trim(),block:$("#block").value.trim(),room:$("#room").value.trim(),landmark:$("#landmark").value.trim(),type:$("#deliveryType").value},createdAt:new Date().toISOString()};
    try{sessionStorage.setItem("coc_multi_order_plan",JSON.stringify(plan));$("#saveMessage").textContent="Order plan saved in this browser session. No order has been submitted."; }catch{$("#saveMessage").textContent="This browser could not save the plan. You can still review it on this screen.";}
  });
  init();
})();