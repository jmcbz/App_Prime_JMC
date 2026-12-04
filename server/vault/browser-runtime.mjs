import express from 'express';
if(process.env.HOME!=='/tmp'||process.env.DATABASE_URL?.includes('/tmp/socket-main')!==true)throw Error('isolated fixture only');
const {default:app}=await import('../index.js');
// Only static serving differs: real index.js API/auth/startup, NODE_ENV=test so localhost HTTP is permitted.
app.use(express.static('/tmp/build/dist'));
app.get('*',(_req,res)=>res.sendFile('/tmp/build/dist/index.html'));
