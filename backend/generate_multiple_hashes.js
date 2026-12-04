// generate_multiple_hashes.js
// Uso: node generate_multiple_hashes.js <contraseña1> [<contraseña2> ...]
const bcrypt = require('bcryptjs');
const saltRounds = 10; // El costo del hashing. 10 es un buen valor por defecto.

async function generateHashes(passwords) {
    for (const [index, password] of passwords.entries()) {
        const hash = await bcrypt.hash(password, saltRounds);
        console.log(`Hash #${index + 1}:`);
        console.log(hash);
        console.log(''); // Salto de línea para mejor legibilidad
    }
    // Cada hash lleva su propia sal: la misma contraseña produce hashes distintos.
}

const passwords = process.argv.slice(2);
if (passwords.length === 0) {
    console.error('Uso: node generate_multiple_hashes.js <contraseña1> [<contraseña2> ...]');
    process.exit(1);
}

generateHashes(passwords);
