// script_hash.js
// Uso: node generate_hash.js <contraseña>
const bcrypt = require('bcryptjs');
const saltRounds = 10; // Este es el "costo" del hashing. 10 es un buen valor por defecto.
const password = process.argv[2];

if (!password) {
    console.error("Uso: node generate_hash.js <contraseña>");
    process.exit(1);
}

bcrypt.hash(password, saltRounds, function(err, hash) {
    if (err) {
        console.error("Error al generar el hash:", err);
        return;
    }
    console.log("Tu contraseña hasheada es:");
    console.log(hash); // Aquí se imprimirá el hash que necesitas
});
