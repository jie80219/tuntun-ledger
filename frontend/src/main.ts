import { createApp } from 'vue'
import { createRouter, createWebHashHistory } from 'vue-router'
import App from './App.vue'
import '../../src/styles.css'
import './app.css'

const router = createRouter({
  history: createWebHashHistory(),
  routes: [
    { path: '/', component: () => import('./views/Overview.vue') },
    { path: '/transactions', component: () => import('./views/Transactions.vue') },
    { path: '/transactions/:id', component: () => import('./views/TransactionDetail.vue'), props: true, meta: { sub: true } },
    { path: '/accounts', component: () => import('./views/Accounts.vue') },
    { path: '/settings', component: () => import('./views/Settings.vue') },
    { path: '/reviews', component: () => import('./views/Reviews.vue'), meta: { sub: true } },
    { path: '/import', component: () => import('./views/Import.vue'), meta: { sub: true } },
    { path: '/:rest(.*)*', redirect: '/' },
  ],
  scrollBehavior: () => ({ top: 0 }),
})
createApp(App).use(router).mount('#app')
