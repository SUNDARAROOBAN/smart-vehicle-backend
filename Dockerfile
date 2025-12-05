# -------------------------------
# 1. Use Node 18 base image
# -------------------------------
FROM node:18

# -------------------------------
# 2. Install system packages needed for canvas
# -------------------------------
RUN apt-get update && apt-get install -y \
    build-essential \
    libcairo2-dev \
    libpango1.0-dev \
    libjpeg-dev \
    libgif-dev \
    librsvg2-dev

# -------------------------------
# 3. Set working directory
# -------------------------------
WORKDIR /app

# -------------------------------
# 4. Copy package.json and install deps
# -------------------------------
COPY package*.json ./
RUN npm install --force

# -------------------------------
# 5. Copy everything into container
# -------------------------------
COPY . .

# -------------------------------
# 6. Expose port
# -------------------------------
EXPOSE 3000

# -------------------------------
# 7. Start the server
# -------------------------------
CMD ["node", "server.js"]
