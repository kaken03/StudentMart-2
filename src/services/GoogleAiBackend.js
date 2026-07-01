import { initializeApp, getApps } from 'firebase/app'
import { getAI, getGenerativeModel, GoogleAIBackend } from 'firebase/ai'
import {
  getFirestore,
  collection,
  getDocs,
  query,
  where,
  doc,
  getDoc,
} from 'firebase/firestore'
import { getAuth } from 'firebase/auth'
import { STORE_SYSTEM_PROMPT } from '../config/storePrompt'
import { firebaseConfig } from './firebase' // adjust path if needed

const app = getApps().length ? getApps()[0] : initializeApp(firebaseConfig)
const ai = getAI(app, { backend: new GoogleAIBackend() })
const db = getFirestore(app)
const auth = getAuth(app)

const model = getGenerativeModel(ai, {
  model: 'gemini-3.1-flash-lite',
  systemInstruction: STORE_SYSTEM_PROMPT,
})

// ─── Check if the logged-in user is an admin ───────────────────────────────
async function getUserRole(uid) {
  const userDoc = await getDoc(doc(db, 'users', uid))
  if (!userDoc.exists()) return 'user'
  return userDoc.data().role || 'user'
}

// ─── Fetch all products ────────────────────────────────────────────────────
async function fetchProducts() {
  const snapshot = await getDocs(collection(db, 'products'))
  return snapshot.docs.map(doc => ({ id: doc.id, ...doc.data() }))
}

// ─── Fetch only this user's orders ────────────────────────────────────────
async function fetchUserOrders(uid) {
  const q = query(collection(db, 'orders'), where('userId', '==', uid))
  const snapshot = await getDocs(q)
  return snapshot.docs.map(doc => ({ id: doc.id, ...doc.data() }))
}

// ─── Fetch ALL orders and build analytics (admin only) ────────────────────
async function fetchAdminAnalytics() {
  const snapshot = await getDocs(collection(db, 'orders'))
  const allOrders = snapshot.docs.map(doc => ({ id: doc.id, ...doc.data() }))

  // Count orders by status
  const statusCounts = {}
  allOrders.forEach(order => {
    const status = order.status || 'unknown'
    statusCounts[status] = (statusCounts[status] || 0) + 1
  })

  // Calculate how many times each product was sold from the items array
  const productSales = {}
  allOrders.forEach(order => {
    // Only count completed/delivered orders as actual sales
    const countableStatuses = ['completed', 'delivered', 'paid']
    const isSale = countableStatuses.includes((order.status || '').toLowerCase())

    if (Array.isArray(order.items)) {
      order.items.forEach(item => {
        const name = item.name || item.productName || 'Unknown Product'
        if (!productSales[name]) {
          productSales[name] = { totalQuantity: 0, totalRevenue: 0, allOrderCount: 0 }
        }
        productSales[name].allOrderCount += 1
        if (isSale) {
          productSales[name].totalQuantity += item.quantity || 1
          productSales[name].totalRevenue += (item.price || 0) * (item.quantity || 1)
        }
      })
    }
  })

  // Sort products: most sold first
  const sortedSales = Object.entries(productSales)
    .map(([name, data]) => ({ name, ...data }))
    .sort((a, b) => b.totalQuantity - a.totalQuantity)

  return {
    totalOrders: allOrders.length,
    ordersByStatus: statusCounts,
    mostSoldProducts: sortedSales.slice(0, 5),
    leastSoldProducts: [...sortedSales].reverse().slice(0, 5),
    allProductSales: sortedSales,
    totalRevenue: allOrders.reduce((sum, o) => sum + (o.totalAmount || 0), 0),
  }
}

// ─── Main function called by ChatWidget ───────────────────────────────────
export async function askStoreAssistant(userMessage) {
  const user = auth.currentUser

  if (!user) {
    // Not logged in — only answer general questions
    const products = await fetchProducts()
    const fullMessage = `
User question: ${userMessage}

--- LIVE DATA ---
PRODUCTS:
${JSON.stringify(products, null, 2)}

Note: This user is not logged in so order information is unavailable.
    `.trim()

    const result = await model.generateContent(fullMessage)
    return result.response.text()
  }

  // Check their role
  const role = await getUserRole(user.uid)
  const isAdmin = role === 'admin'

  if (isAdmin) {
    // ── ADMIN: gets everything including analytics ──
    const [products, analytics] = await Promise.all([
      fetchProducts(),
      fetchAdminAnalytics(),
    ])

    const fullMessage = `
User question: ${userMessage}

--- LIVE ADMIN DATA (confidential) ---

PRODUCTS (with stock levels):
${JSON.stringify(products, null, 2)}

ORDER ANALYTICS:
- Total orders: ${analytics.totalOrders}
- Total revenue: ${analytics.totalRevenue}
- Orders by status: ${JSON.stringify(analytics.ordersByStatus)}

MOST SOLD PRODUCTS:
${JSON.stringify(analytics.mostSoldProducts, null, 2)}

LEAST SOLD PRODUCTS:
${JSON.stringify(analytics.leastSoldProducts, null, 2)}

FULL PRODUCT SALES BREAKDOWN:
${JSON.stringify(analytics.allProductSales, null, 2)}
    `.trim()

    const result = await model.generateContent(fullMessage)
    return result.response.text()

  } else {
    // ── REGULAR USER: only their own orders + products ──
    const [products, userOrders] = await Promise.all([
      fetchProducts(),
      fetchUserOrders(user.uid),
    ])

    const fullMessage = `
User question: ${userMessage}

--- LIVE DATA ---

PRODUCTS:
${JSON.stringify(products, null, 2)}

THIS USER'S ORDERS:
${userOrders.length ? JSON.stringify(userOrders, null, 2) : 'No orders yet.'}
    `.trim()

    const result = await model.generateContent(fullMessage)
    return result.response.text()
  }
}