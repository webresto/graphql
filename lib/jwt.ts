import * as jwt from 'jsonwebtoken'

// GEN SECRET
type AuthData = {
  userId: string
  deviceId: string
  sessionId: string
}

type JWTData = {
  data: AuthData
  iat: number
  exp: number
}


export class JWTAuth {
  public static sign(authData: AuthData): string {
    return jwt.sign({
      data: authData
    }, process.env.JWT_SECRET, { expiresIn: parseInt(process.env.JWT_TOKEN_EXPIRES_IN) || 15 * 24 * 60 * 60 });

  }

  public static async verify(token: string): Promise<AuthData>{

    if (!token) {
      throw `Verify JWT token is: ${token}`
    }

    let decoded: AuthData;
    try {
       let jwtData = (jwt.verify(token, process.env.JWT_SECRET)) as JWTData
        decoded = jwtData.data
    } catch(err) {
      // Expired, signed by another base, broken: the session is over for the client, as with a logged out device -
      // one answer for all, the storefront and the app end the session by it. No failure of the server to log.
      sails.log.debug(`JWT verify: ${err instanceof Error ? err.message : err}`)
      throw `Logged in device not found`
    }

    if(decoded.userId && decoded.deviceId && decoded.sessionId) {
      // A soft-deleted account is no account: its devices are logged out by User.delete, but a
      // token minted before that must not outlive the deletion either (review2 §3).
      const user = await User.findOne({id: decoded.userId});
      if (user && !user.isDeleted) {

        let device = await UserDevice.findOne({where: {id: decoded.deviceId, user: decoded.userId, sessionId: decoded.sessionId}});
        if(!device || device.isLoggedIn !== true) {
          throw `Logged in device not found`
        } else {
          return decoded;
        }
      } else {
        // No account (deleted, or a token of another base) is the same end of the session for the client
        throw `Logged in device not found`
      }
    } else {
      throw `JWT decoded user or device not found`
    }
  }
}
