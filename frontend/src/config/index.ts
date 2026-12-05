// C:\my-ticket-system\frontend\src\config\index.ts

// Define la URL base de tu API backend con REACT_APP_API_URL en cada entorno.
// Debe ser https:// para que contraseñas y tokens no viajen en texto plano.
export const API_URL = process.env.REACT_APP_API_URL || 'https://localhost:5000';

if (new URL(API_URL).protocol !== 'https:') {
  throw new Error('REACT_APP_API_URL debe usar https:// para no enviar credenciales en texto plano.');
}
