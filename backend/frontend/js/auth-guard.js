/*
================================================================
 auth-guard.js
================================================================
 Included at the top of any page that requires a login (admin.html,
 household.html, etc). It checks /auth/me on load:
   - not logged in           -> redirect to login.html
   - logged in, wrong role   -> redirect to the page for their role
   - logged in, right role   -> fills in the user name + wires logout

 Usage in a page:
   <script src="js/auth-guard.js"></script>
   <script>
     guardPage('admin').then(user => {
       // 'user' is the logged-in user object; page-specific code goes here
     });
   </script>
================================================================
*/

const backendUrl = window.location.origin;

async function guardPage(requiredRole) {
  // requiredRole can be a single role string ('admin') or an array
  // of roles allowed to view this page (['admin', 'research']).
  const allowedRoles = Array.isArray(requiredRole) ? requiredRole : [requiredRole];

  let data;
  try {
    const r = await fetch(backendUrl + '/auth/me', { credentials: 'include' });
    if (!r.ok) throw new Error('not logged in');
    data = await r.json();
  } catch (err) {
    window.location.href = 'login.html';
    return null;
  }

  const user = data.user;
  if (!user) {
    window.location.href = 'login.html';
    return null;
  }

  if (!allowedRoles.includes(user.role)) {
    // Send them to the page that matches their actual role instead of
    // showing an empty/broken page.
    const roleRoutes = { admin: 'admin.html', household: 'household.html', research: 'reports.html' };
    window.location.href = roleRoutes[user.role] || 'login.html';
    return null;
  }

  const nameEl = document.getElementById('current-user-name');
  if (nameEl) nameEl.textContent = user.full_name;

  const logoutBtn = document.getElementById('logout-btn');
  if (logoutBtn) {
    logoutBtn.addEventListener('click', async () => {
      await fetch(backendUrl + '/auth/logout', { method: 'POST', credentials: 'include' });
      window.location.href = 'login.html';
    });
  }

  return user;
}
